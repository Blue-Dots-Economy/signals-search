import { z } from 'zod';

export const ContextSchema = z.object({
  version: z.string().default('1.0.0'),
  messageId: z.string().min(1),
  timestamp: z.string().optional(),
  networkId: z.string().min(1),
  domain: z.string().min(1),
  itemType: z.string().min(1),
});

export const PlacePrecisionSchema = z.enum(['postal_code', 'locality', 'city', 'district']);
export type PlacePrecision = z.infer<typeof PlacePrecisionSchema>;

// The point a text address resolved to, echoed so a caller can show what was searched.
export const ResolvedLocationSchema = z.object({
  input: z.string(),
  label: z.string(),
  point: z.object({ type: z.literal('Point'), coordinates: z.tuple([z.number(), z.number()]) }),
  precision: PlacePrecisionSchema,
  radiusMeters: z.number(),
});

const DwithinClauseSchema = z.object({
  op: z.literal('s_dwithin'),
  // When neither geometry nor address is given, the centre is the anchor item's stored location.
  geometry: z.object({ type: z.literal('Point'), coordinates: z.tuple([z.number(), z.number()]) }).optional(),
  // A text place name resolved to a centre; mutually exclusive with geometry and the anchor.
  // A number is accepted and turned into a string: the flat route JSON-parses
  // leaves, so a pincode like "580001" arrives as 580001.
  address: z
    .preprocess((v) => (typeof v === 'number' ? String(v) : v), z.string().trim().min(1).max(200))
    .optional(),
  // Defaults to SEARCH_DEFAULT_DISTANCE_METERS.
  distanceMeters: z.number().positive().optional(),
});

// Viewport filter ("search this area"); a circle around the viewport would
// return items the map does not show. All four bounds are required so a missing
// side is never silently defaulted. Bound order is checked in IntentSchema.
const BboxClauseSchema = z.object({
  op: z.literal('bbox'),
  minLat: z.number().min(-90).max(90),
  minLng: z.number().min(-180).max(180),
  maxLat: z.number().min(-90).max(90),
  maxLng: z.number().min(-180).max(180),
});

// With `.max(1)` on the array below, a radius and a bbox are mutually exclusive.
const SpatialClauseSchema = z.discriminatedUnion('op', [DwithinClauseSchema, BboxClauseSchema]);

const MAX_EPOCH_SECONDS = 253402300799;

const EpochSecondsSchema = z.number().int().min(0).max(MAX_EPOCH_SECONDS);

export const STATUS_GROUPS = ['create', 'accept', 'reject', 'cancel'] as const;

const ACTION_MATCH_TARGETS = new Set(['type', 'status', 'status_group']);
const ACTION_DATE_TARGETS = new Set(['created_at', 'updated_at']);
const ACTION_MATCH_OPS = new Set(['eq', 'neq', 'in', 'not_in']);
const ACTION_DATE_OPS = new Set(['gte', 'lte']);
const STATUS_GROUP_SET: ReadonlySet<string> = new Set(STATUS_GROUPS);

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

const toText = (v: unknown): unknown => (typeof v === 'number' || typeof v === 'boolean' ? String(v) : v);

function coerceActionValues(clause: unknown): unknown {
  if (typeof clause !== 'object' || clause === null) return clause;
  const f = clause as { objType?: unknown; target?: unknown; value?: unknown };
  if (f.objType !== 'action' || typeof f.target !== 'string' || !ACTION_MATCH_TARGETS.has(f.target)) return clause;
  return { ...f, value: Array.isArray(f.value) ? f.value.map(toText) : toText(f.value) };
}

function checkActionClause(f: { op: string; target: string; value: unknown }, ctx: z.RefinementCtx): void {
  if (ACTION_DATE_TARGETS.has(f.target)) {
    if (!ACTION_DATE_OPS.has(f.op)) {
      ctx.addIssue({ code: 'custom', message: `op '${f.op}' is not allowed on action target '${f.target}' (use gte or lte)`, path: ['op'] });
    } else if (!EpochSecondsSchema.safeParse(f.value).success) {
      ctx.addIssue({ code: 'custom', message: `action target '${f.target}' requires whole epoch seconds`, path: ['value'] });
    }
    return;
  }
  if (!ACTION_MATCH_TARGETS.has(f.target)) {
    ctx.addIssue({
      code: 'custom',
      message: `action target must be one of ${[...ACTION_MATCH_TARGETS, ...ACTION_DATE_TARGETS].join(', ')}`,
      path: ['target'],
    });
    return;
  }
  if (!ACTION_MATCH_OPS.has(f.op)) {
    ctx.addIssue({ code: 'custom', message: `op '${f.op}' is not allowed on action target '${f.target}'`, path: ['op'] });
    return;
  }
  const isList = f.op === 'in' || f.op === 'not_in';
  const values = isList ? f.value : [f.value];
  if (!Array.isArray(values) || values.length === 0 || !values.every(isNonEmptyString)) {
    ctx.addIssue({
      code: 'custom',
      message: isList ? `op '${f.op}' requires a non-empty array of strings` : `op '${f.op}' requires a string value`,
      path: ['value'],
    });
    return;
  }
  if (f.target === 'status_group') {
    const unknown = values.filter((v) => !STATUS_GROUP_SET.has(v));
    if (unknown.length > 0) {
      ctx.addIssue({ code: 'custom', message: `unknown status_group ${unknown.join(', ')}; use ${STATUS_GROUPS.join(', ')}`, path: ['value'] });
    }
  }
}

const FilterClauseSchema = z.preprocess(coerceActionValues, z.object({
  objType: z.literal('action').optional(),
  op: z.enum(['eq', 'neq', 'in', 'not_in', 'contains', 'contains_any', 'gt', 'gte', 'lt', 'lte']),
  target: z.string(),
  value: z.unknown(),
}).superRefine((f, ctx) => {
  if (f.objType === 'action') {
    checkActionClause(f, ctx);
    return;
  }
  if (!/^item_state\.\w+$/.test(f.target)) {
    ctx.addIssue({ code: 'custom', message: 'target must be item_state.<field>', path: ['target'] });
  }
  if (f.op === 'not_in') {
    ctx.addIssue({ code: 'custom', message: `op 'not_in' is only allowed on action clauses`, path: ['op'] });
  }
  // Numeric comparators must carry a finite number; otherwise Number(value) in the
  // query builder yields NaN and silently matches nothing.
  if (['gt', 'gte', 'lt', 'lte'].includes(f.op) && (typeof f.value !== 'number' || !Number.isFinite(f.value))) {
    ctx.addIssue({ code: 'custom', message: `op '${f.op}' requires a finite numeric value`, path: ['value'] });
  }
  // `in` is expanded with Array.prototype.map in the builder, so it must be an array.
  if (f.op === 'in' && !Array.isArray(f.value)) {
    ctx.addIssue({ code: 'custom', message: `op 'in' requires an array value`, path: ['value'] });
  }
}));

// Absent selects the inferred ordering (see resolveSort in search_route.ts).
export const SortModeSchema = z.enum(['relevance', 'newest', 'nearest']);
export type SortMode = z.infer<typeof SortModeSchema>;

// Used only for ordering, never as a WHERE predicate, so it needs no anchor.
const OrderingCenterSchema = z.object({
  type: z.literal('Point'),
  coordinates: z.tuple([z.number(), z.number()]), // GeoJSON order: [lng, lat]
});

const DateRangeSchema = z.object({
  gte: EpochSecondsSchema.optional(),
  lte: EpochSecondsSchema.optional(),
}).refine((r) => r.gte === undefined || r.lte === undefined || r.gte <= r.lte, {
  message: 'gte must not be later than lte',
});

const IntentFieldsSchema = z.object({
  textSearch: z.string().min(1).optional(),
  // z.guid(), not z.uuid(): zod 4's .uuid() enforces RFC 9562 version/variant
  // nibbles and would reject accepted ids like '1111...-1111'. Tightening this
  // is an API change.
  item: z.object({ id: z.guid() }).optional(),
  // The search applies one spatial clause, so extras are rejected, not ignored.
  spatial: z.array(SpatialClauseSchema)
    .max(1, 'at most one spatial clause is supported — a point radius (s_dwithin) and a bbox are mutually exclusive')
    .optional(),
  filters: z.array(FilterClauseSchema).optional(),
  // sort and orderingCenter must stay inside intent so cacheKey() covers them;
  // elsewhere, requests differing only in `sort` would share a cache entry.
  sort: SortModeSchema.optional(),
  orderingCenter: OrderingCenterSchema.optional(),
  verified: z.boolean().optional(),
  include_action: z.boolean().optional(),
  created_at: DateRangeSchema.optional(),
  updated_at: DateRangeSchema.optional(),
});

type IntentFields = z.infer<typeof IntentFieldsSchema>;

function checkActionAnchor(intent: IntentFields, ctx: z.RefinementCtx): void {
  if (!intent.item?.id) {
    if (intent.include_action) {
      ctx.addIssue({ code: 'custom', message: 'include_action requires intent.item.id', path: ['include_action'] });
    }
    if (intent.filters?.some((f) => f.objType === 'action')) {
      ctx.addIssue({ code: 'custom', message: 'an action filter requires intent.item.id', path: ['filters'] });
    }
  }
}

function checkAnchorlessSpatial(intent: IntentFields, ctx: z.RefinementCtx): void {
  // An s_dwithin clause with neither geometry nor address takes its centre from
  // the anchor, so it requires item.id. A bbox carries its own bounds.
  const hasAnchorlessSpatial = (intent.spatial ?? []).some(
    (s) => s.op === 's_dwithin' && !s.geometry && !s.address,
  );
  if (hasAnchorlessSpatial && !intent.item?.id) {
    ctx.addIssue({
      code: 'custom',
      message: 'a spatial clause without geometry requires intent.item.id (the location is taken from the anchor item)',
      path: ['spatial'],
    });
  }
}

function checkAddressClauses(intent: IntentFields, ctx: z.RefinementCtx): void {
  for (const s of intent.spatial ?? []) {
    if (s.op !== 's_dwithin' || !s.address) continue;
    if (s.geometry) {
      ctx.addIssue({ code: 'custom', message: 'address and geometry are mutually exclusive', path: ['spatial'] });
    }
    if (intent.item?.id) {
      ctx.addIssue({ code: 'custom', message: 'address cannot be combined with intent.item.id', path: ['spatial'] });
    }
  }
}

function checkBboxClauses(intent: IntentFields, ctx: z.RefinementCtx): void {
  // Misordered bounds are rejected, not swapped: swapping would search an area
  // the caller did not ask for. minLng > maxLng is an antimeridian-crossing
  // viewport, which is unsupported and would otherwise return an empty page.
  for (const s of intent.spatial ?? []) {
    if (s.op !== 'bbox') continue;
    if (s.minLat >= s.maxLat) {
      ctx.addIssue({
        code: 'custom',
        message: 'bbox minLat must be less than maxLat',
        path: ['spatial'],
      });
    }
    if (s.minLng >= s.maxLng) {
      ctx.addIssue({
        code: 'custom',
        message: 'bbox minLng must be less than maxLng (a viewport crossing the antimeridian is not supported)',
        path: ['spatial'],
      });
    }
  }
}

function checkIntent(intent: IntentFields, ctx: z.RefinementCtx): void {
  checkActionAnchor(intent, ctx);
  checkAnchorlessSpatial(intent, ctx);
  checkAddressClauses(intent, ctx);
  checkBboxClauses(intent, ctx);
}

export const IntentSchema = IntentFieldsSchema.superRefine(checkIntent);

// /v2/discover intent: /v1/search's plus `exchangeScope`. With exchange enabled,
// for the exchange's network: `all` (default) this network's records and copies
// from other exchanges, `local` this network's only, `other` copies only.
// Inside intent so cacheKey() covers it.
export const ExchangeScopeSchema = z.enum(['all', 'local', 'other']);
export type ExchangeScope = z.infer<typeof ExchangeScopeSchema>;
export const DiscoverIntentSchema = IntentFieldsSchema.extend({
  exchangeScope: ExchangeScopeSchema.optional(),
}).superRefine(checkIntent);

export const PaginationSchema = z.object({
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
}).default({ limit: 20, offset: 0 });

export const SearchRequestSchema = z.object({
  context: ContextSchema,
  message: z.object({ intent: IntentSchema, pagination: PaginationSchema }),
});
export type SearchRequest = z.infer<typeof SearchRequestSchema>;

/** POST /v2/discover body: /v1/search's, with `exchangeScope` in intent. */
export const DiscoverRequestSchema = z.object({
  context: ContextSchema,
  message: z.object({
    intent: DiscoverIntentSchema,
    pagination: PaginationSchema,
    // Set by the Exchange Adapter only: answer with the sync, not a search.
    sync: z.boolean().optional(),
  }),
});
export type DiscoverRequest = z.infer<typeof DiscoverRequestSchema>;

// POST /v1/search/flat body: a flat record of dot-delimited paths, validated
// against SearchRequestSchema after unflattening.
export const FlatSearchRequestSchema = z.record(z.string(), z.unknown());

export const ItemActionSchema = z.object({
  type: z.string(),
  status: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const ItemResultSchema = z.object({
  item_network: z.string(),
  item_domain: z.string(),
  item_type: z.string(),
  item_id: z.string(),
  item_state: z.record(z.string(), z.unknown()),
  item_locations: z.array(z.object({ lat: z.number(), lng: z.number(), label: z.string().optional() })),
  item_instance_url: z.string().nullable(),
  item_schema_url: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: z.string().nullable(),
  lifecycle_status: z.string(),
  verification_status: z.enum(['pending', 'verified']),
  verified_fields: z.array(z.string()).describe('Names of the profile details whose verification still stands, sorted.'),
  score: z.number().optional(),
  distanceMeters: z.number().optional(),
  action: ItemActionSchema.optional(),
});

export const SearchResponseSchema = z.object({
  context: ContextSchema,
  message: z.object({
    items: z.array(ItemResultSchema),
    meta: z.object({
      total: z.number(),
      limit: z.number(),
      offset: z.number(),
      // The order actually applied, after any degradation or inference.
      sort_applied: SortModeSchema,
    }),
    // Present only when the request carried a spatial address.
    resolvedLocation: ResolvedLocationSchema.optional(),
  }),
});
export type SearchResponse = z.infer<typeof SearchResponseSchema>;

// /v2/discover result: the same fields as /v1/search's. A copy is returned as
// stored: item_network is the exchange that holds it, created_by is the system account.
export const DiscoverItemResultSchema = ItemResultSchema;

export const DiscoverResponseSchema = z.object({
  context: ContextSchema,
  message: z.object({
    items: z.array(DiscoverItemResultSchema),
    meta: z.object({
      total: z.number(),
      limit: z.number(),
      offset: z.number(),
      sort_applied: SortModeSchema,
      // With exchange enabled: how many of `total` are local records and copies.
      totalLocal: z.number().optional(),
      totalOther: z.number().optional(),
    }),
    resolvedLocation: ResolvedLocationSchema.optional(),
  }),
});
export type DiscoverResponse = z.infer<typeof DiscoverResponseSchema>;

// /v2/discover called with the Exchange Adapter's key: one page of this
// exchange's shareable records for another exchange to copy. Public fields
// only, no owner.
export const SyncItemSchema = ItemResultSchema.pick({
  item_network: true, item_domain: true, item_type: true, item_id: true,
  item_state: true, item_locations: true, item_instance_url: true, item_schema_url: true,
  created_at: true, updated_at: true, lifecycle_status: true,
});

export const SyncResponseSchema = z.object({
  context: ContextSchema,
  message: z.object({
    items: z.array(SyncItemSchema),
    meta: z.object({ total: z.number(), limit: z.number(), offset: z.number() }),
  }),
});
export type SyncResponse = z.infer<typeof SyncResponseSchema>;

// A reference to one indexed item (its composite PK). `network` is per ref
// because source and target may be in different networks, gated by the
// cross-network interaction matrix.
export const RelevanceRefSchema = z.object({
  network: z.string().min(1),
  domain: z.string().min(1),
  type: z.string().min(1),
  // z.guid(), not z.uuid(): see IntentSchema.item.
  id: z.guid(),
});

// POST /v1/relevance body. Directional: `source` (e.g. the viewer's profile) is
// scored against `target`, matching the interaction matrix's from→to.
export const RelevanceRequestSchema = z.object({
  source: RelevanceRefSchema,
  target: RelevanceRefSchema,
});
export type RelevanceRequest = z.infer<typeof RelevanceRequestSchema>;

// POST /v1/relevance response: cosine similarity of the two embeddings as a
// percentage in [0, 100].
export const RelevanceResponseSchema = z.object({
  score: z.number(),
});
export type RelevanceResponse = z.infer<typeof RelevanceResponseSchema>;

export const ErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
});

/** Docs page each problem `type` URL points at; the error code is appended. */
export const PROBLEM_TYPE_BASE = 'https://docs.bluedotseconomy.org/errors/';

/** Media type of every error body (RFC 9457). */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/**
 * RFC 9457 problem details. `error` (the upper-case code) and `message` stay
 * beside the standard fields for existing callers. Open to further fields,
 * so adding one is not a breaking change for clients.
 */
export const ProblemSchema = ErrorSchema.extend({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  code: z.string(),
  request_id: z.string(),
  errors: z
    .array(z.object({ pointer: z.string(), code: z.string(), detail: z.string() }))
    .optional(),
}).loose();
export type Problem = z.infer<typeof ProblemSchema>;
export type ProblemFieldError = NonNullable<Problem['errors']>[number];

/** Response-schema entry documenting a problem+json error body. */
export const PROBLEM_RESPONSE = { content: { [PROBLEM_CONTENT_TYPE]: { schema: ProblemSchema } } } as const;
