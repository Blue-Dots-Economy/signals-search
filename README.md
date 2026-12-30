# signals-search

Search & discovery service for **Signals-DPG**. Provides authenticated, ranked-order **similarity search** (vector embeddings via [pgvector](https://github.com/pgvector/pgvector)), **geospatial filtering** (PostGIS), and structured filtering over Signals "items" (profiles).

This is **V1** — a deliberate stepping stone toward the future Beckn/NFH discovery service. It reads the existing **Signals-DPG database only** (single instance, no federation) and replaces the legacy Elasticsearch-based discovery design with Postgres-native search on the shared Postgres instance.

> Status (V1): the ingestion worker, the query API (`POST /v1/search`), and worker hardening for cutover are all implemented and tested. This repo also builds and publishes **both** container images used in deployment — the app image (serves the worker and the API from one image) and the TEI embedding image with `BAAI/bge-m3` baked in — via CI on `develop`. The Helm/deploy wiring lives in `bluedots-automation`, and the enqueue producer + authoritative `item_search` DDL live in `Signals-DPG`. V1 is in deploy/cutover.

## What it answers

- **"Find items relevant to me"** — similarity to an existing item's stored vector (no embedding call; fast path).
- **"Find relevant matches near me"** — similarity + geospatial radius. The radius can be centered on an explicit point, or — when the spatial clause omits `geometry` — on the **anchor item's own stored location** ("near this profile"). A spatial clause without `geometry` therefore requires `intent.item.id`, and the radius falls back to `SEARCH_DEFAULT_DISTANCE_METERS` when `distanceMeters` is omitted.
- **"Show me items relevant to X"** — free-text query embedded at request time.

All are ranked-order results, optionally combined with geo and structured filters, and scoped to allowed cross-domain interactions (seeker↔provider) defined in `network.json`.

### Structured filters

Filter clauses target `item_state.<field>` and support these operators: `eq`, `neq`, `in` (array), `gt`/`gte`/`lt`/`lte` (numeric), `contains` (jsonb `@>` — array field contains **all** given values), and `contains_any` (jsonb `?|` — array field shares **at least one** value with the given list). Field keys are always bound as parameters, never interpolated.

### Action filters and the latest action

With an anchor (`intent.item.id`), a filter clause with `"objType": "action"` filters on the anchor's **latest action** with each result, in either direction and of any type. Targets: `type`, `status` and `status_group` (`create`, `accept`, `reject`, `cancel`, from `metric_categories` in `network.json`; `create` is every status that is not closed) with `eq`, `neq`, `in`, `not_in`; and `created_at`, `updated_at` with `gte`, `lte` in epoch seconds. A result with no action never matches: `neq`/`not_in` keep it, the other operators drop it. `"include_action": true` adds the latest action (`type`, `status`, `created_at`, `updated_at`) to each result that has one. Requests using either skip the result cache.

```json
{ "objType": "action", "op": "neq", "target": "status_group", "value": "create" }
```

### Date filters

`intent.created_at` and `intent.updated_at` take `{ "gte", "lte" }` ranges in whole epoch seconds (UTC), inclusive, on the item's own dates. They work with or without an anchor.

### Verification filter

`intent.verified: true` returns only Verified profiles; absent or `false` returns every live profile, as before. Each result carries `verification_status` (`pending` or `verified`), read from Signals' `items` table.

## How it works (one line)

The Signals item write path enqueues changes to Redis → an **ingestion worker** embeds configured public attributes and upserts an `item_search` row (vector + geography) → an **API service** (`POST /v1/search`) applies hard filters, ranks by vector similarity in Postgres, and caches results in Redis.

```
Signals write path ──enqueue──▶ Redis ──▶ ingestion worker ──embed──▶ item_search (pgvector + PostGIS)
Voice bot ──x-api-key──▶ POST /v1/search ──filter + ANN rank──▶ item_search ──join──▶ items (masked state)
```

## How it works (start to finish)

Two long-running processes share this repo and the same Signals Postgres database. They never talk to each other — their only coupling is the **`item_search` read-model table** (one row per indexed item: vector + geography + lifecycle). That is what makes the write side asynchronous and the read side fast.

### Write path — indexing

```mermaid
flowchart LR
  W[Signals item write] -->|enqueue item_key + op| S[(Redis Stream)]
  S --> C[stream consumer]
  SW[reconciliation sweep] --> I
  C --> I[indexItem]
  I -->|content hash unchanged| K[skip embed, advance source_updated_at]
  I -->|changed| E[embed vectorized fields via TEI]
  E --> U[(item_search: vector + geo + lifecycle)]
  K --> U
```

1. **Enqueue.** Signals' write path pushes `{item_key, op}` onto a Redis Stream. The producer lives in Signals-DPG, not here.
2. **Consume.** The worker reads batches with `XREADGROUP`, and recovers messages stranded by a dead consumer with `XAUTOCLAIM`.
3. **Serialize + embed.** Only fields marked `vectorize` in `network.json` are concatenated and sent to the embedding service. **Private fields are never embedded** — a `private: true` field configured for vectorization makes the registry *throw* at boot rather than skip silently.
4. **Upsert.** One row per `(item_network, item_domain, item_type, item_id)`, carrying the vector, a PostGIS geography, and `lifecycle_status`.
5. **Reconcile.** A periodic sweep re-indexes anything where `items.updated_at` is newer than the version already indexed, and prunes rows whose `items` row has been deleted. This is what catches direct DB writes and migrations that never went through the queue.

**Idempotency is the load-bearing property.** `indexItem` compares a content hash and skips re-embedding when nothing changed, so re-delivery, reclaim and sweep re-runs are all safe to repeat. An item with no vectorizable content is stored with a `NULL` vector rather than being rejected — it stays geo- and filter-searchable.

Internals — poison-message/DLQ handling, sweep isolation, and why the hash covers location and lifecycle — are in **[`src/ingest/README.md`](src/ingest/README.md)**.

### Read path — querying

```mermaid
sequenceDiagram
  participant Caller
  participant API as query API
  participant R as Redis
  participant PG as Postgres
  Caller->>API: POST /v1/search (x-api-key)
  API->>API: auth + served-domain / interaction scope
  alt anchor search (intent.item.id)
    API->>PG: read the anchor's stored vector
  else free text (intent.textSearch)
    API->>API: embed the query via TEI
  end
  API->>PG: filter (live-only + geo + item_state), then rank by cosine
  opt rerank enabled
    API->>API: cross-encoder re-scores the top N
  end
  API->>R: cache the result page
  API-->>Caller: ranked hits + meta
```

1. **Authenticate.** `x-api-key`, validated against Signals' existing key store. A key must be enabled, unexpired, and not out of quota.
2. **Scope.** The caller's served domain, plus the **interaction matrix** from `network.json` for anchor searches — an anchor in another domain is only visible if `anchorDomain → contextDomain` is an allowed interaction, otherwise `403`. This is the real authorization boundary, not the API-key layer.
3. **Get a query vector.** Anchor search reads the item's *stored* vector (no embedding call — the fast path). Free-text embeds the query at request time, on every request: only result *pages* are cached, not query embeddings.
4. **Filter, then rank.** Hard filters run first — `lifecycle_status = 'live'`, PostGIS `ST_DWithin`, and structured `item_state` filters — and only the survivors are ranked by cosine distance. Filtering before ranking is why a narrow query stays cheap.
5. **Optionally rerank.** A cross-encoder can re-score the top results (off by default; see below).
6. **Cache + return.** The result page is cached in Redis for a short TTL. Each hit carries the **whole item row**, so a caller never needs a follow-up fetch.

### How relevance is computed

Every indexed item is turned into a **vector** — a list of numbers positioning it in a space where "similar meaning" means "geometrically close". Relevance is the **cosine** of the angle between two vectors: `1.0` = same direction (as similar as the model can tell), `0` = unrelated. Only the *angle* matters, not length, so a short profile and a long one are compared fairly.

Two models can be involved:

| stage | model | what it does | cost |
|---|---|---|---|
| **Rank** (always) | bi-encoder — BGE-M3 | Items and query are embedded *independently*; ranking is a vector-distance lookup Postgres can index (HNSW) | cheap, precomputed at write |
| **Rerank** (optional) | cross-encoder — `bge-reranker-v2-m3` | Reads query and item *together* and scores the pair directly. More accurate, but cannot be precomputed or indexed | one model call per candidate |

Hence the shape of the system: the bi-encoder narrows thousands of items to a shortlist, and the cross-encoder — when enabled — reorders only that shortlist. Reranking is **off by default** (`RERANK_DEFAULT`).

### Limits and defaults

All are env-configurable; these are the shipped defaults.

| behaviour | default | env |
|---|---|---|
| results per page | 20 (max **100**) | request `limit` / `offset` |
| candidates a reranker sees | 50 — precisely `max(limit, RESULT_TOPN)` | `RESULT_TOPN` |
| result cache TTL | 45s | `CACHE_TTL_SECONDS` |
| reranking | off | `RERANK_DEFAULT` |
| geo radius when `distanceMeters` is omitted | 30 km | `SEARCH_DEFAULT_DISTANCE_METERS` |
| embedding dimension | 1024, fixed at the column | `EMBEDDING_DIM` |

Two guarantees worth stating outright: **live-only** — non-`live` items are never returned; and **PII-safe** — private attributes are never embedded and results carry the masked `item_state`.

### Glossary

| term | meaning |
|---|---|
| **network** | A deployment's whole graph, e.g. `blue_dot`. Search never crosses networks, except `/v1/relevance`. |
| **domain** | A participant kind within a network — `seeker`, `provider`, `aggregator`. |
| **item** | One record: a profile, a job posting. Identified by `(network, domain, type, id)`. |
| **item_search** | The read-model table this service owns: vector + geography + lifecycle, one row per item. |
| **anchor** | An existing item used as the query — "find items relevant to *this* one". No embedding call. |
| **interaction matrix** | The `network.json` rules for which domain may see which. Enforced on anchor search. |
| **vectorize fields** | The `network.json` list of public attributes fed to the embedder. Private fields are rejected. |
| **bi-encoder / cross-encoder** | See the relevance table above. |
| **sweep** | The periodic reconciliation pass that catches anything the queue missed. |

**Where to read next:** [`docs/2026-06-09-signals-search-engine-architecture.md`](docs/2026-06-09-signals-search-engine-architecture.md) for component and latency detail, [`docs/2026-06-09-signals-search-engine-design.md`](docs/2026-06-09-signals-search-engine-design.md) for the decisions and their rationale, and `src/api/schemas.ts` (published at `/documentation`) as the contract's source of truth.

## Stack

- **TypeScript (ESM, NodeNext) + Fastify + Zod**
- **[postgres.js](https://github.com/porsager/postgres)** for DB access (parameterized `sql` templates — no ORM layer)
- **PostgreSQL** with `pgvector` (similarity) and `postgis` (geospatial), on the shared Signals-DPG database
- **Redis** (shared) — ingestion queue + result cache
- **Embedding & reranking via HuggingFace TEI** (in-cluster, OpenAI-compatible) — OSS default **BGE-M3** (Apache-2.0, 1024-dim) for embeddings + optional **bge-reranker-v2-m3** cross-encoder; hosted APIs (Gemini/OpenAI/Voyage) opt-in via config base_url. Output dimension ≤ 2000 for HNSW indexing

## Key design points

- **Vectorize at write, rank at read.** Vectors are precomputed asynchronously; only the query is embedded at request time. No pairwise scores are stored.
- **Similarity runs in Postgres** (pgvector HNSW + cosine) — no in-memory/FAISS layer.
- **PII-safe.** Only public (non-`private`) attributes are vectorized; `item_private_state` is never decrypted for embedding; results return masked state.
- **Full item in each result (#87).** A hit returns the whole item row — `item_id` + masked `item_state` plus `item_instance_url`, `item_schema_url`, `created_at`/`updated_at`, `created_by`, `lifecycle_status` and `verification_status` — so callers don't need a follow-up fetch to hydrate a result.
- **Live-only discovery.** Only `lifecycle_status = 'live'` items are returned.
- **Authenticated.** `/v1/search` requires an API key, validated against Signals' existing key store.

## Flattened search — `POST /v1/search/flat` (for one-level-only tool integrations)

Some LLM-tool platforms (e.g. **Raya / Litwiz**, which drives the voice bot) can only produce a **flat object of string values** — they can't build the deeply nested `/v1/search` body (`message.intent.spatial[].geometry.coordinates`). `POST /v1/search/flat` accepts that flat shape and runs the **exact same search**; the canonical `/v1/search` contract is unchanged.

Rules for the flat body:

- Keys are the **dot-delimited canonical path** into the nested request.
- A **numeric key segment is an array index** (`...filters.0.op`, `...coordinates.1`).
- **Values may all be strings.** Each leaf is `JSON.parse`d to restore its real type (`"20"`→`20`, `"true"`→`true`, `["a","b"]`→array); if it isn't valid JSON it stays a string (`"plumber"`).
- **Type coercion is safe for equality filters.** A numeric-looking value parses to a **number** (`"560001"`→`560001`), but the `eq`/`neq`/`in` filter ops compare `item_state->>field` (text) against the value coerced with `String(...)`, so a numeric-string filter value (pincode, id-like code) still matches a string-stored field — no escaping needed. The one exception is the array op **`contains`** (jsonb `@>`, which is type-strict): to match string elements send them as a JSON-quoted string array, e.g. `"[\"560001\"]"`, not `"[560001]"`.
- **Required string fields must not be all-digits.** An all-numeric `context.messageId`/`networkId` parses to a number and fails validation; send a JSON-quoted string (`"\"12345\""`) if you must use one.
- **Use contiguous array indices from `0`.** A gap (e.g. `filters.0.*` and `filters.2.*` with no `filters.1.*`) leaves a hole in the rebuilt array and is rejected with `400 VALIDATION_ERROR`. Indices are capped (max 10,000) — a larger index is rejected with `400`, not silently expanded into a huge array.
- Keys containing `__proto__`, `constructor`, or `prototype` segments are ignored (they are never valid canonical paths).

Same auth (`x-api-key`), same responses, and the same `400 VALIDATION_ERROR` as `/v1/search` (raised after unflattening — including a malformed flat body, e.g. an over-large index or a key that is both a scalar and a parent). Worked examples, one per mode:

```jsonc
// free-text
{ "context.networkId": "blue_dot", "context.domain": "seeker", "context.itemType": "profile_1.0",
  "context.messageId": "abc-1", "message.intent.textSearch": "plumber" }

// anchor ("more like this profile")
{ "context.networkId": "blue_dot", "context.domain": "seeker", "context.itemType": "profile_1.0",
  "context.messageId": "abc-2", "message.intent.item.id": "0e0f...-uuid" }

// geo (explicit point + radius)
{ "context.networkId": "blue_dot", "context.domain": "seeker", "context.itemType": "profile_1.0",
  "context.messageId": "abc-3", "message.intent.textSearch": "plumber",
  "message.intent.spatial.0.op": "s_dwithin",
  "message.intent.spatial.0.geometry.type": "Point",
  "message.intent.spatial.0.geometry.coordinates.0": "77.59",
  "message.intent.spatial.0.geometry.coordinates.1": "12.97",
  "message.intent.spatial.0.distanceMeters": "5000" }

// structured filter
{ "context.networkId": "blue_dot", "context.domain": "seeker", "context.itemType": "profile_1.0",
  "context.messageId": "abc-4", "message.intent.textSearch": "plumber",
  "message.intent.filters.0.op": "eq",
  "message.intent.filters.0.target": "item_state.trade",
  "message.intent.filters.0.value": "plumber" }
```

The live request/response schema is also published in the generated OpenAPI at `/documentation` (spec JSON at `/documentation/json`).

## Pairwise relevance — `POST /v1/relevance`

Where `/v1/search` ranks a corpus against a query, `/v1/relevance` scores **two specific items against each other**. Given two item references it returns a single relevance **percentage (0–100)** — the cosine similarity of their already-stored embeddings, scaled ×100 (higher = more similar). It performs no embedding call and no writes; both items must already be indexed in `item_search`.

Same auth as search (`x-api-key`). Score only — no band/confidence/reasoning. The body is directional — `source` is scored **from**, `target` is scored **against** — and `source → target` (network + domain) must be an **allowed interaction** (interaction matrix, same gate as anchor search, **cross-network pairs included**). Both items must be **live** and embedded with the **same model version**.

```jsonc
// request — networks may differ (cross-network relevance is supported)
{ "source": { "network": "purple_dot", "domain": "seeker",     "type": "profile_1.0", "id": "0e0f...-uuid" },
  "target": { "network": "blue_dot",   "domain": "aggregator", "type": "profile_1.0", "id": "1a2b...-uuid" } }

// response
{ "score": 87.34 }
```

Error responses:

- `400 VALIDATION_ERROR` — malformed body.
- `403 INTERACTION_NOT_ALLOWED` — `source → target` (network + domain) isn't an allowed interaction.
- `404 RELEVANCE_ITEMS_NOT_INDEXED` — either item is missing, not `live`, or has no embedding.
- `409 RELEVANCE_NOT_COMPARABLE` — the items were embedded with different model versions (e.g. mid model migration), so cosine is meaningless.

## Blue Dots Exchange — records from other exchanges

`POST /v1/search` and `/v1/search/flat` are unchanged: this exchange's records only. Records copied from other exchanges are served by a new version, `POST /v2/discover` and `/v2/discover/flat`. An API change goes under a new version path; `/v1/search` keeps its contract until its callers have moved to v2, and is then removed.

With `EXCHANGE_ENABLED=true`, an exchange holds copies of other exchanges' shareable records and searches them like its own. A copy is an `items` row whose `item_network` is the id of the exchange it came from, in that exchange's own partition (`i_p_<exchange>`, created on its first publish), owned by the `system` user, with `expires_at` set:

```mermaid
flowchart LR
  pub["POST /v1/publish"] -->|records| it[("items<br/>partition per exchange")]
  pub -->|new or changed| q[(signals:item-events, with local records)]
  q --> w[Worker: processEvent]
  w --> is[(item_search)]
  v1["POST /v1/search"] -->|item_network = network| is
  v2["POST /v2/discover"] -->|network or a copy| is
```

| Endpoint | Caller | What it does |
|---|---|---|
| `POST /v1/search` | Any API key | This exchange's records only, as before |
| `POST /v2/discover` | Any API key, without `message.sync` | `/v1/search` plus copies, for the exchange's network (`EXCHANGE_NETWORK_ID`), under the same filters, sorts and paging. Results have `/v1/search`'s fields, as stored: a copy's `item_network` is the exchange that holds it and its `created_by` is `system`; `meta` adds `totalLocal` and `totalOther`. `intent.exchangeScope`: `all` (default), `local` (this network only) or `other` (copies only); `meta.totalLocal` and `totalOther` always count both. |
| `POST /v2/discover` with `message.sync: true` | Exchange Adapter (`Authorization: Bearer` Keycloak token) | Sync: one page of this exchange's live records of one type of `EXCHANGE_NETWORK_ID` (any other network: `404 UNSERVED_DOMAIN`), in `item_id` order, public fields plus the masks that reveal nothing beyond a first letter (name, location, dates, address, age/gender, URLs; phone, email, government id and other private text are held back), no owner; locations keep their coordinates but lose their `label` when the location field is private; the intent is ignored. In a domain with `guardian_consent_required: true` (a configured domain without the flag is not age-gated), a profile is shared only when its owner's age is known and above 18. Copies are never shared on. A sync asked for with an API key (any owner) is refused with `403` (`SYNC_NOT_ALLOWED`), as is the Adapter's token without `message.sync` (`ADAPTER_SYNC_ONLY`); neither is answered with a search. A bad, expired, wrong-client or unverifiable token (including any token with exchange off) is `401`. |
| `POST /v1/publish` | Exchange Adapter only | Stores a page of another exchange's records in `items`, kept to public fields and unlabelled private locations, with `expires_at = now + ttlSeconds`; queues new or changed records for the worker. `complete: true` on the run's last page deletes that exchange's records of the scope the run did not refresh (records on that page count as refreshed), and clears the cached discover pages; when no earlier page of the run is known (none arrived, or its Redis marker was lost), nothing is deleted and the copies lapse at `expires_at`; a run with no records starts with an empty page so its close deletes. A body over 10 MB is refused with `413`. Refused: a source id that is this exchange (`400 PUBLISH_FROM_SELF`); a network id, or one whose partition name is taken (`400 INVALID_EXCHANGE_ID`); a scope outside `EXCHANGE_NETWORK_ID` (`404 UNSERVED_DOMAIN`); per record, an `item_id` already held under another network or exchange (`rejected[]`, `ID_IN_USE`), a record whose `item_id` is not a UUID, whose `item_instance_url` or `item_schema_url` is not an http(s) URL, or whose location is out of range (`INVALID_FIELDS`, with `fields`; an earlier copy of it is kept until it expires), or a record whose public fields do not fit the item schema it is stored under: wrong type, a value outside an enum, or a missing required public field other than an identity key (name, email, phone…), which is never shared (`SCHEMA_INVALID`, with `fields: ["<path>: <reason>"]`); the rest of the page is stored. A mask-shaped value (`R***`, `XXXX-XX-XX`…) in a public field is dropped. |
| `DELETE /v1/exchanges/:exchangeId/records` | Exchange Adapter only | Deletes that exchange's index rows, then detaches and drops its partitions. A network id or this exchange's id is refused. While another query holds `items`, the purge waits up to 2 s for its lock and tries again, up to 5 times, rather than queue every `items` query behind it. |

Copies follow the local indexing path: the same ingest stream (`INGEST_STREAM`) as local records, so a large sync delays local indexing until its events are processed, the same `processEvent` and `indexItem` (no embed when the content hash is unchanged), the same sweep for lost events, and a worker job that deletes expired copies every `EXCHANGE_EXPIRY_INTERVAL_MS`, reading only the copy partitions, and clears the cached discover pages when it deleted any. A copy's schema and vectorize fields are those of `EXCHANGE_NETWORK_ID`. Expired copies are never returned.

| Setting | Default | Use |
|---|---|---|
| `EXCHANGE_ENABLED` | `false` | Turns on everything in this section |
| `EXCHANGE_ID` | - | This exchange's id; publish refuses it as a source. Required when enabled. |
| `KEYCLOAK_ISSUER_URL` | - | Issuer (`iss`) of the Exchange Adapter's token, for example `https://<host>/realms/<realm>`. Required when enabled. |
| `KEYCLOAK_JWKS_URL` | - | Realm JWKS (`.../protocol/openid-connect/certs`), fetched and cached to check the token's signature; may use an internal host. Required when enabled. |
| `EXCHANGE_ADAPTER_CLIENT_ID` | `exchange-adapter` | Keycloak client (`azp`, else `client_id`) of the Exchange Adapter, the only caller of sync, publish and purge. |
| `EXCHANGE_NETWORK_ID` | `blue_dot` | The one network this exchange serves; must be a configured network. Copies belong to it. |
| `DISCOVER_RESULT_ORDER` | `merged` | `merged`: one ranking over local records and copies; `own_first`: local results, then copies |
| `EXCHANGE_PUBLISH_MAX_RECORDS` | `100` | Records per publish call |
| `EXCHANGE_EXPIRY_INTERVAL_MS` | `300000` | How often expired copies are deleted |

`items.expires_at` and the `system` user are defined in Signals-DPG (migration `0023_items_copies`). signals-search creates and drops copy partitions, so its database user must own `items` (in the charts it is `dpg`, the same user as Signals-DPG).

## Operations

Both processes expose HTTP liveness/readiness probes and shut down gracefully on `SIGTERM`/`SIGINT`.

- **API** (`API_PORT`, default 3100): `GET /health` (liveness) and `GET /ready` — readiness pings Postgres and Redis with a 2s timeout; returns `503 {status:"not_ready", checks:{postgres,redis}}` if either is unreachable. Graceful shutdown drains in-flight requests, then closes Redis + Postgres.
- **Worker** (`WORKER_HEALTH_PORT`, default 3101): `GET /health` (liveness) and `GET /ready` — readiness flips to `503` if the ingest loop hasn't made progress within `WORKER_HEARTBEAT_STALE_MS` (default 30s), so a wedged sweep/consumer is visible to k8s. Graceful shutdown lets the current `XREADGROUP` block finish (≤5s), then tears down the sweep timer, health server, and connections.

**Request correlation.** The API reads an inbound `x-request-id` (e.g. from Kong; length-capped at 200 chars) or generates `req-<uuid>` when absent, logs it as `reqId`, and echoes it on the response `x-request-id` header. `x-api-key`/`authorization` headers are redacted from logs.

**Embedding model version.** `EMBEDDING_SERVING_VERSION` (optional) appends a serving tag to `model_version` (`<model>@<dim>` + tag). It is **empty by default** — the value is byte-identical to the historic `<model>@<dim>`, so every stored content hash still matches and nothing re-embeds. Set it (e.g. `tei-1.9`) as part of a deliberate TEI serving-stack upgrade: because `model_version` feeds the ingest content hash, changing it makes the sweep **re-embed the whole corpus** on the next deploy, and it makes `POST /v1/relevance` return `409 RELEVANCE_NOT_COMPARABLE` across generations rather than silently scoring a mixed index.

## Scope

**In V1:** local single-instance search, ingestion worker, query API, embedding abstraction, Redis caching.
**Not in V1:** live cross-instance/federated search (records from other exchanges are copied, see Blue Dots Exchange), Beckn/NFH catalog subscription, learned re-rankers, fine-grained per-caller authorization.

## Design docs

In `docs/`:

- Design spec: `docs/2026-06-09-signals-search-engine-design.md`
- Tech architecture (diagrams): `docs/2026-06-09-signals-search-engine-architecture.md`
- Implementation plans: `docs/superpowers/plans/` (Plan 1 ingestion, Plan 2 query API, Plan 5 worker hardening; Plans 3 & 4 for Signals-DPG and automation live in those repos)

## Development

```bash
pnpm install
pnpm test        # vitest + testcontainers (Docker required; first run builds a pgvector+postgis image)
pnpm typecheck
pnpm build       # tsc -> dist/ (+ copies migration SQL)
pnpm worker      # ingestion worker (DATABASE_URL, REDIS_URL, EMBEDDING_BASE_URL, NETWORK_CONFIG_PATH); also binds a health port on WORKER_HEALTH_PORT
pnpm api         # query API on API_PORT (same env); serves POST /v1/search, /v1/search/flat, /v2/discover, /v2/discover/flat, /v1/relevance, and with exchange on /v1/publish, DELETE /v1/exchanges/:id/records; GET /health, /ready
```

Tests use Testcontainers; ensure Docker is running. The Postgres test image (`test/docker/Dockerfile.postgres`) bundles pgvector + PostGIS. See `.env.example` for all config. Note `RUN_MIGRATIONS` defaults to **off** — the worker assumes the `item_search` schema already exists (owned by Signals-DPG in prod) and fails fast if not; set `RUN_MIGRATIONS=true` for local/dev to apply the bundled migration.

## Container images

Two images are built and published to GHCR by CI:

- **App image** (`Dockerfile`, `.github/workflows/build-image.yml`) — a single multi-stage image that serves both the ingestion worker and the query API; the Helm deployments pick the entrypoint via `command` (default is the API on port 3100). Network configs are mounted at runtime (not baked in). Published as `ghcr.io/blue-dots-economy/signals-search:develop` (+ a `sha` tag) on push to `develop`.
- **TEI embedding image** (`docker/tei-bge-m3/Dockerfile`, `.github/workflows/build-tei-image.yml`) — HuggingFace TEI with `BAAI/bge-m3` (pinned revision) baked in, consumed by the `bluedots-automation` search-embeddings chart. Published as `ghcr.io/blue-dots-economy/tei-bge-m3:cpu-1.7-bge-m3` (+ a `sha` tag) on manual dispatch or when the Dockerfile/pinned revision changes.

## License

[MIT](./LICENSE) © Blue Dots Economy
