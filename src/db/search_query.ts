import type { Sql, PendingQuery, Row } from 'postgres';

export type FilterClause = { op: 'eq' | 'neq' | 'in' | 'contains' | 'contains_any' | 'gt' | 'gte' | 'lt' | 'lte'; target: string; value: unknown };
// Re-declared rather than imported so the db layer never imports from api/.
// The wire enum lives in api/schemas.ts.
export type SortMode = 'relevance' | 'newest' | 'nearest';
export type DateRange = { gte?: number; lte?: number };
export type ActionMatch =
  | { field: 'action_type' | 'action_status'; values: string[]; negate: boolean }
  | { field: 'created_at' | 'updated_at'; range: DateRange };
export type ActionFilter = { exclude: boolean; anyOf: ActionMatch[] };
export type ActionParams = { anchorId: string; filters: ActionFilter[]; include: boolean };
export type ItemAction = { type: string; status: string; created_at: string; updated_at: string };

export type SearchParams = {
  item_network: string;
  item_domain: string;
  item_type: string;
  queryVector?: number[];
  /** ST_DWithin filter: decides membership. */
  spatial?: { lat: number; lng: number; distanceMeters: number };
  /**
   * Viewport filter: decides membership like `spatial` and is mutually exclusive
   * with it (schema-enforced). It contributes no ordering, so "search this area"
   * never changes the sort; send `orderingCenter` too for nearest-first.
   */
  bbox?: { minLat: number; minLng: number; maxLat: number; maxLng: number };
  /**
   * Centre used only to order. It never adds a WHERE predicate, so
   * `sort: 'nearest'` returns the whole candidate set nearest-first.
   */
  orderingCenter?: { lat: number; lng: number };
  /**
   * Resolved by the caller via resolveSort, never inferred here. Absent selects
   * the inferred ordering (cosine, else distance, else indexed_at recency) that
   * callers sending no `sort` rely on.
   */
  sort?: SortMode;
  /**
   * Value-match WHERE predicate over the `vectorize: true` fields, so text
   * narrows while an anchor's embedding still ranks. Set only when an anchor
   * supplies the query vector: without one the text is the query vector, and
   * literal-gating it would remove semantic recall. A `private` field is never
   * in the field set (vectorizeFields throws on one).
   */
  textSearch?: string;
  /** The `vectorize: true` field names, from registry.vectorizeFields(). */
  textSearchFields?: string[];
  filters: FilterClause[];
  createdAt?: DateRange;
  updatedAt?: DateRange;
  /** `true` keeps only Verified profiles; absent or `false` adds no condition. */
  verified?: boolean;
  action?: ActionParams;
  limit: number;
  offset: number;
  /** Set by /v2/discover when exchange is enabled. With `withCopies` (the
   *  exchange's network), copies (items rows whose item_network is not one of
   *  `localNetworks`: the exchange they came from) are searched with the same
   *  filters; `scope` picks the rows returned (`all`, `local`, `other`), while
   *  `totalLocal` / `totalOther` always count both parts. */
  exchange?: {
    withCopies: boolean; scope: 'all' | 'local' | 'other';
    order: 'merged' | 'own_first'; localNetworks: string[];
  };
};
export type SearchRow = {
  item_network: string; item_domain: string; item_type: string; item_id: string;
  item_state: Record<string, unknown>; item_locations: { lat: number; lng: number; label?: string }[];
  item_instance_url: string | null; item_schema_url: string | null;
  created_at: string; updated_at: string; created_by: string | null; lifecycle_status: string;
  verification_status: 'pending' | 'verified';
  verified_fields: string[];
  score?: number; distanceMeters?: number;
  action?: ItemAction;
};

function fieldKey(target: string): string {
  return target.slice('item_state.'.length); // schema-validated as item_state.<field>
}

function filterFragment(sql: Sql, f: FilterClause): PendingQuery<Row[]> {
  const key = fieldKey(f.target);
  switch (f.op) {
    case 'eq':  return sql`(i.item_state->>${key}) = ${String(f.value)}`;
    case 'neq': return sql`(i.item_state->>${key}) IS DISTINCT FROM ${String(f.value)}`;
    case 'in':  return sql`(i.item_state->>${key}) = ANY(${(f.value as unknown[]).map(String)})`;
    case 'gt':  return sql`(i.item_state->>${key})::numeric >  ${Number(f.value)}`;
    case 'gte': return sql`(i.item_state->>${key})::numeric >= ${Number(f.value)}`;
    case 'lt':  return sql`(i.item_state->>${key})::numeric <  ${Number(f.value)}`;
    case 'lte': return sql`(i.item_state->>${key})::numeric <= ${Number(f.value)}`;
    case 'contains': {
      const arr = Array.isArray(f.value) ? f.value : [f.value];
      // Must bind via sql.json(). A `${JSON.stringify(arr)}::jsonb` cast is sent
      // as text and re-parsed into a jsonb string scalar, so `@>` never matches.
      return sql`(i.item_state->${key}) @> ${sql.json(arr as unknown as Parameters<typeof sql.json>[0])}`;
    }
    case 'contains_any': {
      // jsonb `?|`: the array field shares at least one value with the list.
      // Values are bound as a text[] parameter; postgres.js treats `?|` as a
      // literal operator, not a placeholder.
      const arr = (Array.isArray(f.value) ? f.value : [f.value]).map(String);
      return sql`(i.item_state->${key}) ?| ${arr}::text[]`;
    }
  }
}

// Escapes ILIKE metacharacters so a typed `%`, `_` or `\` matches itself
// (backslash is ILIKE's default escape character).
function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Text narrowing predicate: every whitespace-separated term must appear in some
 * vectorized field (AND across terms, OR across fields). Tokenized because one
 * contiguous `%q%` misses multi-word queries whose words sit in different
 * fields. Field names and terms are bound as parameters. For an array-valued
 * field, `->>` yields the serialized JSON array, so ILIKE matches that text.
 */
function textFragment(sql: Sql, q: string, fields: string[]): PendingQuery<Row[]> | undefined {
  if (fields.length === 0) return undefined;
  const terms = q.split(/\s+/).filter((t) => t.length > 0);
  if (terms.length === 0) return undefined;

  const perTerm = terms.map((term) => {
    const like = `%${escapeLikePattern(term)}%`;
    const parts = fields.map((f) => sql`COALESCE(i.item_state->>${f}, '') ILIKE ${like}`);
    return parts.reduce((acc, part, i) => (i === 0 ? part : sql`${acc} OR ${part}`), parts[0]);
  });
  const wrapped = perTerm.map((frag) => sql`(${frag})`);
  return wrapped.reduce((acc, frag, i) => (i === 0 ? frag : sql`${acc} AND ${frag}`), wrapped[0]);
}

function joinWith(sql: Sql, parts: PendingQuery<Row[]>[], op: 'AND' | 'OR'): PendingQuery<Row[]> {
  const sep = op === 'AND' ? sql` AND ` : sql` OR `;
  const joined = parts.reduce((acc, part, i) => (i === 0 ? sql`(${part})` : sql`${acc}${sep}(${part})`), sql``);
  return sql`(${joined})`;
}

function dateRangeFragment(sql: Sql, column: PendingQuery<Row[]>, r: DateRange): PendingQuery<Row[]> {
  const parts: PendingQuery<Row[]>[] = [];
  if (r.gte !== undefined) parts.push(sql`${column} >= to_timestamp(${r.gte}::double precision)`);
  if (r.lte !== undefined) parts.push(sql`${column} <= to_timestamp(${r.lte}::double precision)`);
  return parts.length > 0 ? joinWith(sql, parts, 'AND') : sql`TRUE`;
}

function actionMatchFragment(sql: Sql, m: ActionMatch): PendingQuery<Row[]> {
  switch (m.field) {
    case 'action_type':
      return m.negate ? sql`l.action_type <> ALL(${m.values}::text[])` : sql`l.action_type = ANY(${m.values}::text[])`;
    case 'action_status':
      return m.negate ? sql`l.action_status <> ALL(${m.values}::text[])` : sql`l.action_status = ANY(${m.values}::text[])`;
    case 'created_at':
      return dateRangeFragment(sql, sql`l.created_at`, m.range);
    case 'updated_at':
      return dateRangeFragment(sql, sql`l.updated_at`, m.range);
  }
}

function actionFilterFragment(sql: Sql, f: ActionFilter): PendingQuery<Row[]> {
  const matches = joinWith(sql, f.anyOf.map((m) => actionMatchFragment(sql, m)), 'OR');
  return f.exclude
    ? sql`(l.partner IS NULL OR NOT ${matches})`
    : sql`(l.partner IS NOT NULL AND ${matches})`;
}

function latestActionCte(sql: Sql, network: string, anchorId: string): PendingQuery<Row[]> {
  return sql`WITH latest AS (
    SELECT DISTINCT ON (a.partner) a.partner, a.action_type, a.action_status, a.created_at, a.updated_at
    FROM (
      SELECT target_item_id AS partner, action_id, action_type, action_status, created_at, updated_at
      FROM item_actions
      WHERE partition_network = ${network} AND source_item_id = ${anchorId}
      UNION ALL
      SELECT source_item_id AS partner, action_id, action_type, action_status, created_at, updated_at
      FROM item_actions
      WHERE partition_network = ${network} AND target_item_id = ${anchorId}
    ) a
    ORDER BY a.partner, a.created_at DESC, a.action_id DESC
  )`;
}

// Only the spatial clause (radius or bbox) filters on location; an ordering
// centre never appears here.
function buildWhere(sql: Sql, p: SearchParams, networkCond?: PendingQuery<Row[]>): PendingQuery<Row[]> {
  const conds: PendingQuery<Row[]>[] = [
    sql`i.lifecycle_status = 'live'`,
    sql`${networkCond ?? sql`s.item_network = ${p.item_network}`} AND s.item_domain = ${p.item_domain} AND s.item_type = ${p.item_type}`,
  ];
  if (p.verified) conds.push(sql`i.verification_status = 'verified'`);
  for (const f of p.filters) conds.push(filterFragment(sql, f));
  if (p.createdAt) conds.push(dateRangeFragment(sql, sql`i.created_at`, p.createdAt));
  if (p.updatedAt) conds.push(dateRangeFragment(sql, sql`i.updated_at`, p.updatedAt));
  for (const f of p.action?.filters ?? []) conds.push(actionFilterFragment(sql, f));
  if (p.textSearch && p.textSearchFields?.length) {
    const frag = textFragment(sql, p.textSearch, p.textSearchFields);
    if (frag) conds.push(sql`(${frag})`);
  }
  if (p.spatial) {
    conds.push(sql`ST_DWithin(
      s.geo,
      ST_SetSRID(ST_MakePoint(${p.spatial.lng}, ${p.spatial.lat}), 4326)::geography,
      ${p.spatial.distanceMeters}
    )`);
  }
  if (p.bbox) {
    // ST_MakeEnvelope takes (xmin, ymin, xmax, ymax) = (minLng, minLat, maxLng, maxLat).
    const envelope = sql`ST_MakeEnvelope(${p.bbox.minLng}, ${p.bbox.minLat}, ${p.bbox.maxLng}, ${p.bbox.maxLat}, 4326)`;

    // Design: docs/architecture/bbox-filter.md
    // The exact test is planar because a map viewport is a lat/lng rectangle;
    // geodesic polygon edges bow toward the pole. Boundary-inclusive.
    const exact = sql`ST_Intersects(s.geo::geometry, ${envelope})`;

    // The geography `&&` prefilter keeps item_search_geo_gist in use (the
    // geometry cast alone defeats it). It is only valid when both spans are
    // under 180°: wider envelopes invert and match nothing, and antipodal edges
    // make the geography cast throw.
    const withinGeodeticLimits =
      p.bbox.maxLng - p.bbox.minLng < 180 && p.bbox.maxLat - p.bbox.minLat < 180;

    conds.push(
      withinGeodeticLimits
        ? sql`s.geo && ${envelope}::geography AND ${exact}`
        : exact,
    );
  }

  return conds.reduce<PendingQuery<Row[]>>(
    (acc, c, i) => (i === 0 ? c : sql`${acc} AND ${c}`),
    conds[0],
  );
}

/**
 * Centre used to measure and order by distance. The ordering centre wins over
 * the radius filter's centre; with neither, no distance is computed.
 */
function distanceCenter(p: SearchParams): { lat: number; lng: number } | undefined {
  if (p.orderingCenter) return p.orderingCenter;
  if (p.spatial) return { lat: p.spatial.lat, lng: p.spatial.lng };
  return undefined;
}

type OrderKind = 'cosine' | 'distance' | 'recency' | 'indexed';

/**
 * Which order one search uses. Every order except cosine ends in an `item_id`
 * tiebreaker so tied rows page deterministically. Cosine has none because a
 * second sort key makes the HNSW index unusable.
 *
 * Design: docs/architecture/search-ordering-and-paging.md
 */
function orderKind(p: SearchParams, hasVector: boolean, hasDistCenter: boolean): OrderKind {
  if (p.sort === undefined) {
    // No sort requested: the inferred ordering.
    if (hasVector) return 'cosine';
    if (p.spatial) return 'distance';
    return 'indexed';
  }
  switch (p.sort) {
    case 'relevance':
      // Defence in depth: resolveSort already degrades vectorless relevance.
      return hasVector ? 'cosine' : 'recency';
    case 'nearest':
      // Ordering adds no ST_DWithin, so the candidate set is never truncated.
      // Location-less rows sort last.
      return hasDistCenter ? 'distance' : 'recency';
    case 'newest':
      return 'recency';
  }
}

/** ORDER BY over the `s`/`i` aliases of one table pair. */
function buildOrderBy(
  sql: Sql,
  kind: OrderKind,
  vecLiteral: string | null,
  distExpr: PendingQuery<Row[]>,
): PendingQuery<Row[]> {
  const tiebreak = sql`s.item_id ASC`;
  switch (kind) {
    case 'cosine': return sql`s.embedding <=> ${vecLiteral}::vector ASC`;
    case 'distance': return sql`${distExpr} ASC NULLS LAST, ${tiebreak}`;
    // Recency is i.created_at, not indexed_at, so a re-index or backfill does not
    // reshuffle the feed. The inferred (no-sort) path keeps indexed_at so its
    // behaviour does not change.
    case 'recency': return sql`i.created_at DESC, ${tiebreak}`;
    case 'indexed': return sql`s.indexed_at DESC, ${tiebreak}`;
  }
}

/** The same order over the merged rows `d` of local records and copies. */
function buildMergedOrderBy(sql: Sql, kind: OrderKind, ownFirst: boolean): PendingQuery<Row[]> {
  const first = ownFirst ? sql`d.is_local DESC, ` : sql``;
  switch (kind) {
    // score = 1 - cosine distance; a NULL embedding sorts last, as with `<=>`.
    case 'cosine': return sql`${first}d.score DESC NULLS LAST`;
    case 'distance': return sql`${first}d."distanceMeters" ASC NULLS LAST, d.item_id ASC`;
    case 'recency': return sql`${first}d.created_at DESC, d.item_id ASC`;
    case 'indexed': return sql`${first}d.indexed_at DESC, d.item_id ASC`;
  }
}

export type SearchResult = { rows: SearchRow[]; total: number; totalLocal?: number; totalOther?: number };

type RawRow = {
  item_network: string; item_domain: string; item_type: string; item_id: string;
  item_state: Record<string, unknown>; item_locations: unknown;
  item_instance_url: string | null; item_schema_url: string | null;
  created_at: Date; updated_at: Date; created_by: string | null; lifecycle_status: string;
  verification_status: 'pending' | 'verified';
  verified_fields: string[];
  score: string | number | null; distanceMeters: string | number | null;
  action_type?: string | null; action_status?: string | null;
  action_created_at?: Date | null; action_updated_at?: Date | null;
};

function toSearchRow(r: RawRow): SearchRow {
  return {
    item_network: r.item_network,
    item_domain: r.item_domain,
    item_type: r.item_type,
    item_id: r.item_id,
    item_state: r.item_state,
    item_locations: r.item_locations as { lat: number; lng: number; label?: string }[],
    item_instance_url: r.item_instance_url,
    item_schema_url: r.item_schema_url,
    // postgres.js returns Date; ItemResultSchema declares these as ISO strings.
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
    created_by: r.created_by,
    lifecycle_status: r.lifecycle_status,
    verification_status: r.verification_status,
    verified_fields: r.verified_fields,
    score: r.score !== null && r.score !== undefined ? Number(r.score) : undefined,
    distanceMeters: r.distanceMeters !== null && r.distanceMeters !== undefined ? Number(r.distanceMeters) : undefined,
    action: r.action_type && r.action_status && r.action_created_at && r.action_updated_at
      ? {
          type: r.action_type,
          status: r.action_status,
          created_at: r.action_created_at.toISOString(),
          updated_at: r.action_updated_at.toISOString(),
        }
      : undefined,
  };
}

/** Which records a copy-aware search reads. */
function networkScope(sql: Sql, p: SearchParams, locals: string[], part: 'all' | 'local' | 'copies'): PendingQuery<Row[]> {
  const local = sql`s.item_network = ${p.item_network}`;
  const copies = sql`(s.item_network <> ALL(${locals}::text[]) AND i.expires_at > now())`;
  if (part === 'local') return local;
  if (part === 'copies') return copies;
  return sql`(${local} OR ${copies})`;
}

/**
 * Local records and copies under one set of filters (/v2/discover). Copies are
 * items rows of other exchanges' partitions, so both are read from the same
 * tables. `merged` ranks them in one query. `own_first` runs a local part and a
 * copies part, each with its own index-backed ORDER BY and LIMIT offset+limit,
 * and cuts the page from the merged rows. Copies have no actions: the action
 * join matches local rows only, so an action filter treats a copy as a result
 * with no action.
 */
async function searchWithCopies(
  sql: Sql,
  p: SearchParams,
  q: {
    scoreSel: PendingQuery<Row[]>; distExpr: PendingQuery<Row[]>;
    orderBy: PendingQuery<Row[]>; kind: OrderKind;
    exchange: NonNullable<SearchParams['exchange']>;
  },
): Promise<SearchResult> {
  const locals = q.exchange.localNetworks;
  const withLatest = p.action ? latestActionCte(sql, p.item_network, p.action.anchorId) : sql``;
  const joinLatest = p.action
    ? sql`LEFT JOIN latest l ON l.partner = s.item_id AND s.item_network = ${p.item_network}`
    : sql``;
  const actionSel = p.action?.include
    ? sql`, l.action_type, l.action_status, l.created_at AS action_created_at, l.updated_at AS action_updated_at`
    : sql``;
  const from = sql`item_search s JOIN items i USING (item_network, item_domain, item_type, item_id)`;
  const select = sql`
    SELECT s.item_network, s.item_domain, s.item_type, s.item_id::text AS item_id,
           i.item_state, i.item_locations, i.item_instance_url, i.item_schema_url,
           i.created_at, i.updated_at, i.created_by, i.lifecycle_status, i.verification_status, i.verified_fields,
           s.indexed_at, (s.item_network = ${p.item_network}) AS is_local,
           ${q.scoreSel} AS score,
           ${q.distExpr} AS "distanceMeters"
           ${actionSel}`;
  // Rows are returned as stored: a copy's item_network is the exchange that
  // holds it and its created_by is the system account.
  const toRow = (r: RawRow) => toSearchRow(r);

  const allWhere = buildWhere(sql, p, networkScope(sql, p, locals, 'all'));
  const [{ total: totalAll, totalLocal }] = await sql<{ total: number; totalLocal: number }[]>`
    ${withLatest}
    SELECT count(*)::int AS total, (count(*) FILTER (WHERE s.item_network = ${p.item_network}))::int AS "totalLocal"
    FROM ${from} ${joinLatest} WHERE ${allWhere}`;
  const totalOther = totalAll - totalLocal;

  // One part only: this network's records, or copies only.
  if (q.exchange.scope !== 'all') {
    const which = q.exchange.scope === 'local' ? 'local' : 'copies';
    const raw = await sql<RawRow[]>`
      ${withLatest}
      ${select}
      FROM ${from} ${joinLatest}
      WHERE ${buildWhere(sql, p, networkScope(sql, p, locals, which))}
      ORDER BY ${q.orderBy}
      LIMIT ${p.limit} OFFSET ${p.offset}`;
    const total = which === 'local' ? totalLocal : totalOther;
    return { rows: raw.map(toRow), total, totalLocal, totalOther };
  }

  const total = totalAll;
  if (q.exchange.order === 'merged') {
    const raw = await sql<RawRow[]>`
      ${withLatest}
      ${select}
      FROM ${from} ${joinLatest}
      WHERE ${allWhere}
      ORDER BY ${q.orderBy}
      LIMIT ${p.limit} OFFSET ${p.offset}`;
    return { rows: raw.map(toRow), total, totalLocal, totalOther };
  }

  const part = (which: 'local' | 'copies') => sql`
    ${select}
    FROM ${from} ${joinLatest}
    WHERE ${buildWhere(sql, p, networkScope(sql, p, locals, which))}
    ORDER BY ${q.orderBy}
    LIMIT ${p.offset + p.limit}`;
  const raw = await sql<RawRow[]>`
    ${withLatest}
    SELECT d.* FROM ((${part('local')}) UNION ALL (${part('copies')})) d
    ORDER BY ${buildMergedOrderBy(sql, q.kind, true)}
    LIMIT ${p.limit} OFFSET ${p.offset}`;
  return { rows: raw.map(toRow), total, totalLocal, totalOther };
}

export async function searchItems(sql: Sql, p: SearchParams): Promise<SearchResult> {
  const vecLiteral = p.queryVector ? `[${p.queryVector.join(',')}]` : null;

  const scoreSel = vecLiteral
    ? sql`(1 - (s.embedding <=> ${vecLiteral}::vector))::float8`
    : sql`NULL::float8`;

  const distCenter = distanceCenter(p);
  const distExpr = distCenter
    ? sql`ST_Distance(
        s.geo,
        ST_SetSRID(ST_MakePoint(${distCenter.lng}, ${distCenter.lat}), 4326)::geography
      )::float8`
    : sql`NULL::float8`;

  const kind = orderKind(p, !!vecLiteral, !!distCenter);
  const orderBy = buildOrderBy(sql, kind, vecLiteral, distExpr);
  if (p.exchange?.withCopies) {
    return searchWithCopies(sql, p, { scoreSel, distExpr, orderBy, kind, exchange: p.exchange });
  }

  const where = buildWhere(sql, p);
  const withLatest = p.action ? latestActionCte(sql, p.item_network, p.action.anchorId) : sql``;
  const joinLatest = p.action ? sql`LEFT JOIN latest l ON l.partner = s.item_id` : sql``;
  const actionSel = p.action?.include
    ? sql`, l.action_type, l.action_status, l.created_at AS action_created_at, l.updated_at AS action_updated_at`
    : sql``;

  const raw = await sql<RawRow[]>`
    ${withLatest}
    SELECT s.item_network, s.item_domain, s.item_type, s.item_id::text AS item_id,
           i.item_state, i.item_locations,
           i.item_instance_url, i.item_schema_url,
           i.created_at, i.updated_at, i.created_by, i.lifecycle_status, i.verification_status, i.verified_fields,
           ${scoreSel} AS score,
           ${distExpr} AS "distanceMeters"
           ${actionSel}
    FROM item_search s
    JOIN items i USING (item_network, item_domain, item_type, item_id)
    ${joinLatest}
    WHERE ${where}
    ORDER BY ${orderBy}
    LIMIT ${p.limit} OFFSET ${p.offset}`;

  const rows = raw.map(toSearchRow);
  const exchange = p.exchange;

  const [{ total }] = await sql<{ total: number }[]>`
    ${withLatest}
    SELECT count(*)::int AS total
    FROM item_search s JOIN items i USING (item_network, item_domain, item_type, item_id)
    ${joinLatest}
    WHERE ${where}`;

  return exchange ? { rows, total, totalLocal: total, totalOther: 0 } : { rows, total };
}
