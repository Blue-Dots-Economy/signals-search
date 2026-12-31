import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { ApiDeps } from './server.js';
import {
  SearchRequestSchema, FlatSearchRequestSchema, SearchResponseSchema, ErrorSchema,
  DiscoverRequestSchema, DiscoverResponseSchema, SyncResponseSchema,
  type DiscoverRequest, type SearchResponse, type SortMode,
} from './schemas.js';
import { z } from 'zod';
import { syncPage } from '../db/exchange_sync_query.js';
import { publicLocations, publicState } from '../exchange/shareable.js';
import type { Caller } from './auth.js';
import { authenticateApiKey } from './auth.js';
import { bearerToken } from './adapter_token.js';
import { searchItems, type ActionFilter, type ActionMatch, type FilterClause } from '../db/search_query.js';
import type { MetricBucket, NetworkRegistry } from '../config/network_registry.js';
import { serializeItemText } from '../ingest/serialize.js';
import { cacheKey, getCached, setCached } from './result_cache.js';
import { TeiReranker } from '../rerank/reranker.js';
import { unflatten } from './unflatten.js';
import { DEFAULT_RADIUS_BY_PRECISION, type ExchangeConfig } from '../config.js';
import { ownFirst } from '../exchange/order.js';

type ResolvedLocation = NonNullable<SearchResponse['message']['resolvedLocation']>;

type ActionClause = { op: string; target: string; value: unknown };

function toActionFilter(registry: NetworkRegistry, network: string, f: ActionClause): ActionFilter {
  if (f.target === 'created_at' || f.target === 'updated_at') {
    const bound = f.op === 'gte' ? { gte: f.value as number } : { lte: f.value as number };
    return { exclude: false, anyOf: [{ field: f.target, range: bound }] };
  }
  const values = (Array.isArray(f.value) ? f.value : [f.value]) as string[];
  const exclude = f.op === 'neq' || f.op === 'not_in';
  let anyOf: ActionMatch[];
  if (f.target === 'status_group') {
    anyOf = values.map((g) => {
      const set = registry.statusGroup(network, g as MetricBucket);
      return { field: 'action_status', values: set.statuses, negate: set.negate };
    });
  } else {
    anyOf = [{ field: f.target === 'type' ? 'action_type' : 'action_status', values, negate: false }];
  }
  return { exclude, anyOf };
}

// Re-exported from the wire schema so accepted and reported values cannot drift.
export type { SortMode } from './schemas.js';

/**
 * Resolves the order the request actually gets. An unsatisfiable `sort` never
 * errors: it degrades to `newest`, reported via `meta.sort_applied`. With no
 * `sort`, the inferred precedence (cosine, else distance, else recency) applies.
 */
export function resolveSort(input: {
  requested?: SortMode;
  hasAnchor: boolean;
  hasText: boolean;
  hasCenter: boolean;
  hasSpatialFilter: boolean;
}): SortMode {
  const canRelevance = input.hasAnchor || input.hasText;

  if (input.requested === 'relevance') return canRelevance ? 'relevance' : 'newest';
  if (input.requested === 'nearest') return input.hasCenter ? 'nearest' : 'newest';
  if (input.requested === 'newest') return 'newest';

  // No explicit sort: the inferred ordering.
  if (canRelevance) return 'relevance';
  if (input.hasSpatialFilter && input.hasCenter) return 'nearest';
  return 'newest';
}

export type OrderingCenter = { lat: number; lng: number };

/**
 * Resolves the centre that `sort: 'nearest'` orders around. First match wins:
 * explicit `intent.orderingCenter`, then the radius filter's centre, then the
 * anchor's stored location. Undefined makes resolveSort degrade `nearest` to
 * `newest`. A centre needs no spatial filter, so nearest-first can span the
 * whole network.
 */
export function resolveOrderingCenter(input: {
  explicit?: { coordinates: [number, number] };
  spatialFilter?: { lat: number; lng: number };
  anchorLat: number | null;
  anchorLng: number | null;
}): OrderingCenter | undefined {
  // GeoJSON order is [lng, lat].
  if (input.explicit) {
    return { lat: input.explicit.coordinates[1], lng: input.explicit.coordinates[0] };
  }
  if (input.spatialFilter) {
    return { lat: input.spatialFilter.lat, lng: input.spatialFilter.lng };
  }
  if (input.anchorLat != null && input.anchorLng != null) {
    return { lat: input.anchorLat, lng: input.anchorLng };
  }
  return undefined;
}

function geocoderUnavailable(reply: FastifyReply): FastifyReply {
  return reply.code(503).send({ error: 'GEOCODER_UNAVAILABLE', message: 'Geocoding is temporarily unavailable; retry later' });
}

/**
 * /v2/discover called with the Exchange Adapter's token: one page of this
 * exchange's live records of the context scope, for another exchange to copy.
 * Intent and filters are ignored; records page in a stable order. Copies are
 * never returned. Each record is reduced to public fields; profiles in an
 * age-gated domain are shared only for owners known to be over 18. Never cached.
 */
async function runSync(
  reply: FastifyReply, deps: ApiDeps, exchange: ExchangeConfig, body: DiscoverRequest,
): Promise<FastifyReply> {
  const { context, message } = body;
  const { networkId, domain, itemType } = context;
  // Only the exchange network's records take part in the exchange.
  if (networkId !== exchange.networkId) {
    return reply.code(404).send({ error: 'UNSERVED_DOMAIN', message: `${networkId} is not this exchange's network` });
  }
  const schema = deps.registry.itemSchema(networkId, domain, itemType);
  if (!schema) {
    return reply.code(404).send({ error: 'UNSERVED_DOMAIN', message: `${networkId}/${domain}/${itemType} not served` });
  }
  const { limit, offset } = message.pagination;
  const { rows, total } = await syncPage(deps.sql, {
    item_network: networkId, item_domain: domain, item_type: itemType,
    ageGated: deps.registry.guardianConsentRequired(networkId, domain),
    limit, offset,
  });
  return reply.code(200).send({
    context,
    message: {
      items: rows.map((r) => ({
        item_network: r.item_network, item_domain: r.item_domain, item_type: r.item_type, item_id: r.item_id,
        item_state: publicState(r.item_state, schema) ?? {},
        item_locations: publicLocations(r.item_locations ?? [], schema),
        item_instance_url: r.item_instance_url, item_schema_url: r.item_schema_url,
        created_at: r.created_at.toISOString(), updated_at: r.updated_at.toISOString(),
        lifecycle_status: r.lifecycle_status,
      })),
      meta: { total, limit, offset },
    },
  });
}

// Single execution path for /v1/search, /v2/discover and their /flat forms; the
// routes differ only in how they parse the body. `version: 'v2'` adds records
// copied from other exchanges when exchange is enabled; v1 never sees them.
async function runSearch(
  reply: FastifyReply, deps: ApiDeps, body: DiscoverRequest, version: 'v1' | 'v2' = 'v1',
): Promise<FastifyReply> {
  const { context, message } = body;
  const { networkId, domain, itemType } = context;
  // Copies belong to the exchange's one network: other networks have none.
  const exchange = version === 'v2' && deps.exchange
    ? {
        withCopies: networkId === deps.exchange.networkId,
        scope: message.intent.exchangeScope ?? 'all',
        order: deps.resultOrder ?? 'merged',
        localNetworks: deps.registry.networkIds(),
      }
    : undefined;

  if (!deps.registry.hasDomain(networkId, domain)) {
    return reply.code(404).send({ error: 'UNSERVED_DOMAIN', message: `${networkId}/${domain} not served` });
  }

  // The anchor and the interaction matrix are checked before the cache lookup,
  // so authorization and anchor freshness are never served from cache.
  let queryVector: number[] | undefined;
  // Anchor's stored location, used when a radius clause omits geometry.
  let anchorLat: number | null = null;
  let anchorLng: number | null = null;
  if (message.intent.item?.id) {
    // geo is a MultiPoint: ST_GeometryN takes the first point (ST_PointN
    // returns NULL). Scoping by item_network uses the PK index and keeps the
    // anchor inside the caller's network; a cross-network anchor would be an
    // authz hole. Domain and type are not scoped because the anchor may belong
    // to another domain; the interaction matrix below authorizes that.
    // With copies included, the anchor may also be a copy (an item_network that
    // is not a configured network; copies have stored vectors too). A local
    // record wins; an expired copy is not an anchor.
    const rows = exchange?.withCopies
      ? await deps.sql<{ item_domain: string; embedding: string | null; lat: number | null; lng: number | null }[]>`
          SELECT s.item_domain, s.embedding::text AS embedding,
                 ST_Y(ST_GeometryN(s.geo::geometry, 1)) AS lat,
                 ST_X(ST_GeometryN(s.geo::geometry, 1)) AS lng
          FROM item_search s
          JOIN items i USING (item_network, item_domain, item_type, item_id)
          WHERE s.item_id = ${message.intent.item.id}
            AND (s.item_network = ${networkId}
              OR (s.item_network <> ALL(${exchange.localNetworks}::text[]) AND i.expires_at > now()))
          ORDER BY (s.item_network = ${networkId}) DESC
          LIMIT 1`
      : await deps.sql<{ item_domain: string; embedding: string | null; lat: number | null; lng: number | null }[]>`
          SELECT item_domain, embedding::text AS embedding,
                 ST_Y(ST_GeometryN(geo::geometry, 1)) AS lat,
                 ST_X(ST_GeometryN(geo::geometry, 1)) AS lng
          FROM item_search
          WHERE item_network = ${networkId} AND item_id = ${message.intent.item.id}
          LIMIT 1`;
    if (rows.length === 0 || !rows[0].embedding) {
      return reply.code(404).send({ error: 'ANCHOR_NOT_FOUND', message: 'anchor item not indexed' });
    }
    if (!deps.registry.isInteractionAllowed(networkId, rows[0].item_domain, domain)) {
      return reply.code(403).send({ error: 'INTERACTION_NOT_ALLOWED', message: `${rows[0].item_domain} → ${domain} not permitted` });
    }
    queryVector = JSON.parse(rows[0].embedding) as number[];
    anchorLat = rows[0].lat;
    anchorLng = rows[0].lng;
  }

  // At most one spatial clause (schema-enforced): a radius or a bbox.
  const spatialClause = message.intent.spatial?.[0];
  const radiusClause = spatialClause?.op === 's_dwithin' ? spatialClause : undefined;
  const bboxClause = spatialClause?.op === 'bbox' ? spatialClause : undefined;
  const pagination = message.pagination;
  const normalized = { networkId, domain, itemType, intent: message.intent, pagination };
  // v2 pages may hold copies, so they never share a cache entry with v1.
  const key = cacheKey(version === 'v2' ? { ...normalized, api: 'v2' } : normalized);
  const allFilters = message.intent.filters ?? [];
  const actionClauses = allFilters.filter((f) => f.objType === 'action');
  const knownTypes = deps.registry.actionTypes(networkId);
  const unknownType = actionClauses
    .filter((f) => f.target === 'type')
    .flatMap((f) => (Array.isArray(f.value) ? f.value : [f.value]) as string[])
    .find((t) => !knownTypes.includes(t));
  if (unknownType !== undefined) {
    return reply.code(400).send({
      error: 'VALIDATION_ERROR',
      message: `unknown action type '${unknownType}' for network ${networkId}; use ${knownTypes.join(', ')}`,
    });
  }
  const includeAction = message.intent.include_action === true;
  const anchorId = message.intent.item?.id;
  const action = anchorId && (actionClauses.length > 0 || includeAction)
    ? { anchorId, include: includeAction, filters: actionClauses.map((f) => toActionFilter(deps.registry, networkId, f)) }
    : undefined;
  const cacheable = action === undefined;
  const cached = cacheable ? await getCached<SearchResponse>(deps.redis, key) : null;
  if (cached) return reply.code(200).send(cached);

  // Without an anchor, the text is embedded as the query vector; with one, the
  // anchor's vector ranks and the text narrows (see textSearch below). Embedding
  // is the most expensive hop, so it runs only on a cache miss. No
  // interaction-matrix check applies: there is no anchor source domain, and
  // context.domain passed the served-domain check above.
  if (!queryVector && message.intent.textSearch) {
    [queryVector] = await deps.embedder.embed([message.intent.textSearch]);
  }

  // Radius centre: the explicit geometry, else the resolved address, else the
  // anchor's location (the schema requires item.id when geometry is absent), else 422.
  let spatialParam: { lat: number; lng: number; distanceMeters: number } | undefined;
  let resolvedLocation: ResolvedLocation | undefined;
  if (radiusClause?.address) {
    // Checked before the anchor fallback: an address clause has no geometry and no anchor.
    if (!deps.geocoder) return geocoderUnavailable(reply);
    const found = await deps.geocoder.resolve(radiusClause.address);
    if (found.kind === 'not_found') {
      return reply.code(422).send({
        error: 'LOCATION_NOT_RESOLVED',
        message: `Could not resolve location '${radiusClause.address}' to a place`,
      });
    }
    if (found.kind === 'unavailable') {
      // The address is user input and can be PII; log the reason only.
      reply.log.warn({ reason: found.reason }, 'geocoder unavailable');
      return geocoderUnavailable(reply);
    }
    const radii = deps.radiusByPrecision ?? DEFAULT_RADIUS_BY_PRECISION;
    const radiusMeters = radiusClause.distanceMeters ?? radii[found.precision];
    spatialParam = { lat: found.lat, lng: found.lng, distanceMeters: radiusMeters };
    resolvedLocation = {
      input: radiusClause.address,
      label: found.label,
      point: { type: 'Point', coordinates: [found.lng, found.lat] },
      precision: found.precision,
      radiusMeters,
    };
  } else if (radiusClause) {
    const distanceMeters = radiusClause.distanceMeters ?? deps.defaultDistanceMeters;
    if (radiusClause.geometry) {
      spatialParam = { lat: radiusClause.geometry.coordinates[1], lng: radiusClause.geometry.coordinates[0], distanceMeters };
    } else if (anchorLat != null && anchorLng != null) {
      spatialParam = { lat: anchorLat, lng: anchorLng, distanceMeters };
    } else {
      return reply.code(422).send({
        error: 'ANCHOR_HAS_NO_LOCATION',
        message: 'the anchor item has no stored location. Provide geometry with distanceMeters to search a specific area, or remove the spatial clause to search without a location filter.',
      });
    }
  }

  // A candidate only: it reaches the query only if the resolved sort is nearest.
  const candidateCenter = resolveOrderingCenter({
    explicit: message.intent.orderingCenter,
    spatialFilter: spatialParam,
    anchorLat,
    anchorLng,
  });

  const sortApplied: SortMode = resolveSort({
    requested: message.intent.sort,
    hasAnchor: !!message.intent.item?.id,
    hasText: !!message.intent.textSearch,
    hasCenter: !!candidateCenter,
    // Radius only, not bbox: the inferred SQL orders by distance only for a
    // radius clause, so counting a bbox would misreport `meta.sort_applied`.
    hasSpatialFilter: !!spatialParam,
  });

  // Rerank needs RERANK_DEFAULT, an endpoint, free text (the cross-encoder scores
  // query vs document) and a resolved `relevance` sort; reranking a recency or
  // distance page would contradict meta.sort_applied. It over-fetches `topN`
  // rows from offset 0 and slices the page back out, so a page beyond that
  // window skips reranking and pages natively. willRerank must gate both the
  // over-fetch and the slice-back.
  const rerankEligible = deps.rerank.defaultOn
    && !!deps.rerank.baseUrl
    && !!message.intent.textSearch
    && sortApplied === 'relevance';
  const topN = Math.max(pagination.limit, deps.rerank.topN);
  const willRerank = rerankEligible && pagination.offset + pagination.limit <= topN;
  // The centre is forwarded only for a nearest sort; otherwise every anchor
  // search would emit distanceMeters. A radius filter still supplies its own
  // centre inside search_query. `sort` is forwarded only when the caller sent
  // one, so an absent sort keeps the inferred ordering.
  const requestedSort = message.intent.sort;
  const { rows, total, totalLocal, totalOther } = await searchItems(deps.sql, {
    item_network: networkId, item_domain: domain, item_type: itemType,
    queryVector,
    spatial: spatialParam,
    // Membership only: a bbox never contributes an ordering centre.
    ...(bboxClause
      ? { bbox: { minLat: bboxClause.minLat, minLng: bboxClause.minLng, maxLat: bboxClause.maxLat, maxLng: bboxClause.maxLng } }
      : {}),
    ...(requestedSort ? { sort: sortApplied } : {}),
    ...(requestedSort && sortApplied === 'nearest' ? { orderingCenter: candidateCenter } : {}),
    // Text narrows on the vectorized fields only when an anchor is present.
    // Without one the text is the query vector and must rank, not filter, or
    // semantic recall is lost.
    ...(message.intent.textSearch && message.intent.item?.id
      ? {
          textSearch: message.intent.textSearch,
          textSearchFields: deps.registry.vectorizeFields(networkId, domain, itemType).map((f) => f.path),
        }
      : {}),
    filters: allFilters.filter((f) => f.objType !== 'action') as FilterClause[],
    createdAt: message.intent.created_at,
    updatedAt: message.intent.updated_at,
    verified: message.intent.verified,
    action,
    limit: willRerank ? topN : pagination.limit,
    offset: willRerank ? 0 : pagination.offset,
    exchange,
  });

  let ordered = rows;
  if (willRerank) {
    if (rows.length > 1 && message.intent.textSearch && deps.rerank.baseUrl) {
      const fields = deps.registry.vectorizeFields(networkId, domain, itemType);
      const texts = rows.map((r) => serializeItemText(r.item_state, fields));
      const order = await new TeiReranker({ baseUrl: deps.rerank.baseUrl, model: deps.rerank.model })
        .rerank(message.intent.textSearch, texts);
      ordered = order.map((i) => rows[i]);
      // own_first holds after rerank too: rerank orders within local records
      // and within copies, never across them.
      if (exchange?.withCopies && exchange.order === 'own_first') {
        ordered = ownFirst(ordered, exchange.localNetworks);
      }
    }
    // Over-fetched from offset 0, so slice out the requested page.
    ordered = ordered.slice(pagination.offset, pagination.offset + pagination.limit);
  }

  const response = {
    context,
    message: {
      items: ordered.map((r) => ({
        item_network: r.item_network, item_domain: r.item_domain, item_type: r.item_type, item_id: r.item_id,
        item_state: r.item_state, item_locations: r.item_locations ?? [],
        item_instance_url: r.item_instance_url, item_schema_url: r.item_schema_url,
        created_at: r.created_at, updated_at: r.updated_at, created_by: r.created_by, lifecycle_status: r.lifecycle_status,
        verification_status: r.verification_status,
        ...(r.score != null ? { score: Number(r.score.toFixed(4)) } : {}),
        ...(r.distanceMeters != null ? { distanceMeters: Math.round(r.distanceMeters) } : {}),
        ...(r.action ? { action: r.action } : {}),
      })),
      meta: {
        total, limit: pagination.limit, offset: pagination.offset, sort_applied: sortApplied,
        ...(exchange ? { totalLocal: totalLocal ?? total, totalOther: totalOther ?? 0 } : {}),
      },
      ...(resolvedLocation ? { resolvedLocation } : {}),
    },
  };
  if (cacheable) await setCached(deps.redis, key, response, deps.cacheTtlSeconds);
  return reply.code(200).send(response);
}

const errorResponses = {
  400: ErrorSchema,
  401: ErrorSchema,
  403: ErrorSchema,
  404: ErrorSchema,
  422: ErrorSchema,
  503: ErrorSchema,
} as const;

const SEARCH_RESPONSES = { 200: SearchResponseSchema, ...errorResponses } as const;
const DISCOVER_RESPONSES = { 200: z.union([DiscoverResponseSchema, SyncResponseSchema]), ...errorResponses } as const;

async function requireApiKey(deps: ApiDeps, apiKey: string | undefined, reply: FastifyReply): Promise<Caller | null> {
  const caller = await authenticateApiKey(deps.sql, apiKey);
  if (!caller) {
    await reply.code(401).send({ error: 'UNAUTHORIZED', message: 'valid x-api-key required' });
    return null;
  }
  return caller;
}

/** Unflattens a /flat body and validates it with `schema`; on failure sends the
 *  400 and returns undefined. */
async function parseFlat<T>(
  schema: z.ZodType<T>, body: unknown, reply: FastifyReply,
): Promise<T | undefined> {
  // unflatten throws on malformed keys (e.g. {"a":"1","a.b":"2"}); map that to
  // the schema path's 400, never a 500.
  let nested: unknown;
  try {
    nested = unflatten(body as Record<string, unknown>);
  } catch {
    await reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'malformed flat body: keys could not be un-flattened' });
    return undefined;
  }
  const parsed = schema.safeParse(nested);
  if (!parsed.success) {
    // Path-prefixed message: raw ZodError JSON is unhelpful to this route's
    // non-developer integrators.
    const message = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`)
      .join('; ');
    await reply.code(400).send({ error: 'VALIDATION_ERROR', message });
    return undefined;
  }
  return parsed.data;
}

const SEARCH_DESCRIPTION =
  'Beckn-aligned envelope. Provide any combination of textSearch, an anchor item.id, ' +
  'spatial, orderingCenter, sort, and filters. Ordering: pass `intent.sort` ' +
  '(relevance | newest | nearest); when omitted, ordering is inferred as ' +
  'cosine → distance → recency for backward compatibility. `intent.spatial` ' +
  'FILTERS (s_dwithin); `intent.orderingCenter` only ORDERS and never filters. ' +
  '`meta.sort_applied` always reports the order actually used — an order whose ' +
  'precondition is unmet degrades to newest rather than erroring. textSearch ' +
  'narrows results even when an anchor supplies the ranking vector. With an anchor, ' +
  'a filter with objType "action" filters on the anchor\'s latest action with each ' +
  'result, and include_action returns that action. created_at / updated_at filter ' +
  'the item\'s own dates in epoch seconds.';

const FLAT_DESCRIPTION = (path: string) =>
  `Same search as POST ${path}, but the body is a FLAT object whose keys are ` +
  'dot-delimited canonical paths (a numeric segment is an array index) and whose ' +
  'values may all be strings. Leaves are JSON-parsed to restore real types, then ' +
  'validated against the canonical schema. Numeric-looking filter values are parsed ' +
  'as numbers; send a JSON-quoted string (e.g. "\\"560001\\"") to keep one a string.';

const DISCOVER_DESCRIPTION =
  '/v1/search with records copied from other Blue Dots exchanges. With exchange enabled, ' +
  'results for the exchange\'s network include copies; intent.exchangeScope picks all (default), ' +
  'local (this network only) or other (copies only); meta.totalLocal and totalOther always count both. ' +
  'Results are returned as stored: a copy\'s item_network is the id of the ' +
  'exchange that holds it and its created_by is system. With message.sync: true, ' +
  'which only the Exchange Adapter (Authorization: Bearer token) may send and it must send, it returns one page of ' +
  'this exchange\'s own shareable records instead (sync: public fields only, no copies, intent ' +
  'ignored); any other caller asking for a sync, or the Adapter asking without it, gets 403. ' + SEARCH_DESCRIPTION;

/**
 * `/v1/search` and `/v1/search/flat`: this exchange's records only, unchanged.
 * `/v2/discover` and `/v2/discover/flat`: the same search with records copied
 * from other exchanges, and the sync answer for the Exchange Adapter. An API
 * change is added under a new version; v1 keeps its contract until its callers
 * have moved.
 */
export function registerSearchRoute(app: FastifyInstance, deps: ApiDeps): void {
  app.withTypeProvider<ZodTypeProvider>().post('/v1/search', {
    schema: {
      tags: ['search'],
      summary: 'Search items by meaning, location, and/or structured filters',
      description: SEARCH_DESCRIPTION,
      security: [{ apiKeyAuth: [] }],
      body: SearchRequestSchema,
      response: SEARCH_RESPONSES,
    },
  }, async (request, reply) => {
    if (!(await requireApiKey(deps, request.headers['x-api-key'] as string | undefined, reply))) return reply;
    return runSearch(reply, deps, request.body);
  });

  // For callers that can only emit a one-level object of strings (e.g. Raya LLM
  // tools). The body is unflattened, then validated with SearchRequestSchema.
  app.withTypeProvider<ZodTypeProvider>().post('/v1/search/flat', {
    schema: {
      tags: ['search'],
      summary: 'Flattened search for one-level-only tool integrations (e.g. Raya)',
      description: FLAT_DESCRIPTION('/v1/search'),
      security: [{ apiKeyAuth: [] }],
      // Permissive: validation happens after unflattening.
      body: FlatSearchRequestSchema,
      response: SEARCH_RESPONSES,
    },
  }, async (request, reply) => {
    if (!(await requireApiKey(deps, request.headers['x-api-key'] as string | undefined, reply))) return reply;
    const body = await parseFlat(SearchRequestSchema, request.body, reply);
    if (!body) return reply;
    return runSearch(reply, deps, body);
  });

  // The Exchange Adapter is the caller with a valid Keycloak token; every other
  // caller, whatever its API key's owner, is a plain caller.
  const authenticateDiscover = async (request: FastifyRequest, reply: FastifyReply): Promise<{ isAdapter: boolean } | null> => {
    const token = bearerToken(request);
    if (token === undefined) {
      return (await requireApiKey(deps, request.headers['x-api-key'] as string | undefined, reply)) ? { isAdapter: false } : null;
    }
    if (token && deps.exchange && deps.adapterToken && (await deps.adapterToken(token))) return { isAdapter: true };
    await reply.code(401).send({ error: 'UNAUTHORIZED', message: 'valid bearer token required' });
    return null;
  };

  const discover = async (reply: FastifyReply, isAdapter: boolean, body: DiscoverRequest) => {
    // A sync is asked for explicitly (message.sync) and answered only to the
    // Exchange Adapter, whose token may only sync. Any other combination is
    // refused, never answered with a search: with exchange off the Adapter's
    // sync fails instead of receiving search results to pass on.
    const wantsSync = body.message.sync === true;
    if (wantsSync && !isAdapter) {
      return reply.code(403).send({ error: 'SYNC_NOT_ALLOWED', message: 'only the Exchange Adapter can ask for a sync' });
    }
    if (isAdapter && !wantsSync) {
      return reply.code(403).send({ error: 'ADAPTER_SYNC_ONLY', message: "the Exchange Adapter can only ask for a sync (message.sync: true)" });
    }
    if (wantsSync && deps.exchange) return runSync(reply, deps, deps.exchange, body);
    return runSearch(reply, deps, body, 'v2');
  };

  app.withTypeProvider<ZodTypeProvider>().post('/v2/discover', {
    schema: {
      tags: ['search'],
      summary: 'Discover items here and in other Blue Dots exchanges',
      description: DISCOVER_DESCRIPTION,
      security: [{ apiKeyAuth: [] }, { bearerAuth: [] }],
      body: DiscoverRequestSchema,
      response: DISCOVER_RESPONSES,
    },
  }, async (request, reply) => {
    const auth = await authenticateDiscover(request, reply);
    if (!auth) return reply;
    return discover(reply, auth.isAdapter, request.body);
  });

  app.withTypeProvider<ZodTypeProvider>().post('/v2/discover/flat', {
    schema: {
      tags: ['search'],
      summary: 'Flattened discover for one-level-only tool integrations',
      description: FLAT_DESCRIPTION('/v2/discover'),
      security: [{ apiKeyAuth: [] }, { bearerAuth: [] }],
      body: FlatSearchRequestSchema,
      response: DISCOVER_RESPONSES,
    },
  }, async (request, reply) => {
    const auth = await authenticateDiscover(request, reply);
    if (!auth) return reply;
    const body = await parseFlat(DiscoverRequestSchema, request.body, reply);
    if (!body) return reply;
    return discover(reply, auth.isAdapter, body);
  });
}
