import type { Sql } from 'postgres';
import type { Redis } from 'ioredis';
import type { NetworkRegistry } from '../config/network_registry.js';
import type { ItemLocation } from '../db/item_search_repo.js';
import { cacheKey, clearResultCache } from '../api/result_cache.js';
import { publicLocations, publicState } from './shareable.js';
import { checkAgainstSchema } from './validate.js';
import { ensureCopyPartition, SYSTEM_USER_ID } from './partition.js';

export type Scope = { item_network: string; item_domain: string; item_type: string };

export type PublishRecord = Scope & {
  item_id: string;
  item_state: Record<string, unknown>;
  item_locations: ItemLocation[];
  item_instance_url: string;
  item_schema_url: string;
  created_at: string;
  updated_at: string;
  lifecycle_status: string;
};

export type PublishInput = {
  sourceExchangeId: string;
  syncRunId: string;
  ttlSeconds: number;
  scope: Scope;
  records: PublishRecord[];
  complete: boolean;
};

export type PublishResult = {
  accepted: number;
  unchanged: number;
  deleted: number;
  /** `fields` lists what made a record `SCHEMA_INVALID` (R1.9), as `<path>: <reason>`. */
  rejected: { item_id: string; reason: string; fields?: string[] }[];
};

export type PublishDeps = { sql: Sql; redis: Redis; registry: NetworkRegistry; stream: string };

/** Redis key marking a sync run known here: when its first page arrived (epoch seconds, DB clock). */
export function runStartKey(exchangeId: string, syncRunId: string): string {
  return `exchange:sync-run:${exchangeId}:${syncRunId}`;
}

/**
 * Redis set of the item ids a sync run rejected for their content (SCHEMA_INVALID,
 * or INVALID_FIELDS with a UUID item_id): their copies stay until expires_at.
 */
export function schemaInvalidKey(exchangeId: string, syncRunId: string): string {
  return `${runStartKey(exchangeId, syncRunId)}:schema-invalid`;
}

/** Redis set of the item ids a sync run stored or refreshed. */
export function refreshedKey(exchangeId: string, syncRunId: string): string {
  return `${runStartKey(exchangeId, syncRunId)}:refreshed`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * The fields of a record Signals-DPG cannot serve: an `item_id` that is not
 * a UUID, URLs that are not http(s), and locations out of range. Such a record
 * is rejected as INVALID_FIELDS, so one bad record never breaks a list or map.
 */
export function invalidRecordFields(
  r: Pick<PublishRecord, 'item_id' | 'item_instance_url' | 'item_schema_url' | 'item_locations'>,
): string[] {
  const invalid: string[] = [];
  if (!UUID.test(r.item_id)) invalid.push('item_id');
  if (!isHttpUrl(r.item_instance_url)) invalid.push('item_instance_url');
  if (!isHttpUrl(r.item_schema_url)) invalid.push('item_schema_url');
  (r.item_locations ?? []).forEach((l, i) => {
    if (!(Math.abs(l.lat) <= 90 && Math.abs(l.lng) <= 180)) invalid.push(`item_locations[${i}]`);
  });
  return invalid;
}

/** A record rejected as SCHEMA_INVALID: its public state, the problems, its public locations. */
export type RejectedRecord = { state: Record<string, unknown>; invalid: string[]; locations: ItemLocation[] };

/**
 * The copy to keep for a rejected record, or null when the held copy needs no
 * change. It never holds more than the source now shares: a field the record
 * no longer carries is dropped, a field it carries takes the sent value (a
 * mask, when the source made it private), and the locations are the sent
 * ones. Only a field the schema check rejected keeps its held value.
 */
export function keptCopy(
  held: { state: Record<string, unknown>; locations: ItemLocation[] },
  sent: RejectedRecord,
): { state: Record<string, unknown>; locations: ItemLocation[] } | null {
  // `<path>: <reason>`; the top-level field is the path up to `.` or `[`.
  const rejected = new Set(sent.invalid.map((p) => p.split(/[.[:]/, 1)[0]!.trim()));
  const state = Object.fromEntries(Object.entries(held.state)
    .filter(([k]) => k in sent.state)
    .map(([k, v]) => [k, rejected.has(k) ? v : sent.state[k]]));
  const locations = sent.locations;
  if (cacheKey({ s: state, l: locations }) === cacheKey({ s: held.state, l: held.locations })) return null;
  return { state, locations };
}

// A run's marker outlives the run; a day is longer than any full pull.
const RUN_MARKER_TTL_SECONDS = 86_400;

function sameScope(r: Scope, s: Scope): boolean {
  return r.item_network === s.item_network && r.item_domain === s.item_domain && r.item_type === s.item_type;
}

/** What a copy's index derives from, plus the source version: a record whose
 *  signature is unchanged is not queued again. */
function signature(r: { item_state: unknown; item_locations: unknown; lifecycle_status: string; updated_at: string | Date }): string {
  return cacheKey({
    s: r.item_state, l: r.item_locations, c: r.lifecycle_status,
    u: new Date(r.updated_at).getTime(),
  });
}

/**
 * Stores one page of records copied from another exchange in `items`, under
 * `item_network = sourceExchangeId` (that exchange's partition, created on its
 * first publish) and owned by the 'system' user. Each record is kept to its
 * public fields, upserted with `expires_at = now() + ttlSeconds`, and queued for
 * indexing only when new or changed. With `complete`, the run's last page, rows
 * of that exchange and scope that this run did not refresh are deleted. The
 * caller has checked that the scope is served here and that the exchange id is
 * not a local network or this exchange.
 */
export async function publishRecords(deps: PublishDeps, input: PublishInput): Promise<PublishResult> {
  const { sql, redis, registry, stream } = deps;
  const { sourceExchangeId: exchangeId, scope, ttlSeconds } = input;
  const schema = registry.itemSchema(scope.item_network, scope.item_domain, scope.item_type);
  const result: PublishResult = { accepted: 0, unchanged: 0, deleted: 0, rejected: [] };

  // The run is known here from its first page on. The closing call never
  // starts it: a run whose earlier pages are unknown (none arrived, or the
  // marker was lost) must not delete what those pages stored.
  const markerTtl = ttlSeconds + RUN_MARKER_TTL_SECONDS;
  if (!input.complete) {
    const [{ now }] = await sql<{ now: string }[]>`SELECT extract(epoch FROM now())::text AS now`;
    await redis.set(runStartKey(exchangeId, input.syncRunId), now, 'EX', markerTtl, 'NX');
  }

  const valid: PublishRecord[] = [];
  const schemaInvalid: ({ item_id: string } & RejectedRecord)[] = [];
  const invalidFieldIds: string[] = [];
  for (const r of input.records) {
    const badFields = invalidRecordFields(r);
    if (!sameScope(r, scope)) {
      result.rejected.push({ item_id: r.item_id, reason: 'OUT_OF_SCOPE' });
    } else if (badFields.length > 0) {
      result.rejected.push({ item_id: r.item_id, reason: 'INVALID_FIELDS', fields: badFields });
      // Its last good copy stays until it expires; a non-UUID id has no copy.
      if (UUID.test(r.item_id)) invalidFieldIds.push(r.item_id);
    } else if (r.lifecycle_status !== 'live') {
      result.rejected.push({ item_id: r.item_id, reason: 'NOT_LIVE' });
    } else {
      // Public fields first (R1.6), then the shape of what is left against the
      // target schema (R1.9): a record a mapping left invalid is not stored.
      const shared = publicState(r.item_state, schema) ?? {};
      const checked = checkAgainstSchema(shared, schema);
      if (checked.invalid.length > 0) {
        result.rejected.push({ item_id: r.item_id, reason: 'SCHEMA_INVALID', fields: checked.invalid });
        schemaInvalid.push({ item_id: r.item_id, state: shared, invalid: checked.invalid, locations: publicLocations(r.item_locations ?? [], schema) });
        continue;
      }
      valid.push({
        ...r,
        item_state: checked.state,
        item_locations: publicLocations(r.item_locations ?? [], schema),
      });
    }
  }

  const keptIds = [...schemaInvalid.map((r) => r.item_id), ...invalidFieldIds];
  if (keptIds.length > 0) {
    const key = schemaInvalidKey(exchangeId, input.syncRunId);
    await redis.multi()
      .sadd(key, ...keptIds)
      .expire(key, markerTtl)
      .exec();
  }

  // An item_id held under any other item_network (a local record, or a copy
  // from another exchange) is refused: Signals-DPG has paths that find an item
  // by item_id alone and take one row.
  const candidateIds = valid.map((r) => r.item_id);
  const taken = candidateIds.length === 0 ? [] : await sql<{ item_id: string }[]>`
    SELECT DISTINCT item_id::text AS item_id FROM items
    WHERE item_id = ANY(${candidateIds}::uuid[]) AND item_network <> ${exchangeId}`;
  const takenIds = new Set(taken.map((t) => t.item_id));
  for (const r of valid.filter((v) => takenIds.has(v.item_id))) {
    result.rejected.push({ item_id: r.item_id, reason: 'ID_IN_USE' });
  }
  const storable = valid.filter((v) => !takenIds.has(v.item_id));

  // A partition only for an exchange and domain with something to store, so a
  // refused or empty page leaves none behind.
  if (storable.length > 0) await ensureCopyPartition(sql, exchangeId, scope.item_domain);

  const changed: string[] = [];
  let stripped = 0;
  await sql.begin(async (tx) => {
    const ids = storable.map((r) => r.item_id);
    const held = ids.length === 0 ? [] : await tx<{ item_id: string; item_state: unknown; item_locations: unknown; lifecycle_status: string; updated_at: Date }[]>`
      SELECT item_id::text AS item_id, item_state, item_locations, lifecycle_status, updated_at
      FROM items
      WHERE item_network = ${exchangeId}
        AND item_domain = ${scope.item_domain} AND item_type = ${scope.item_type}
        AND item_id = ANY(${ids}::uuid[])`;
    const heldSig = new Map(held.map((h) => [h.item_id, signature(h)]));

    for (const r of storable) {
      await tx`
        INSERT INTO items
          (item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url,
           item_state, item_locations, created_by, lifecycle_status, created_at, updated_at, expires_at)
        VALUES (
          ${exchangeId}, ${r.item_domain}, ${r.item_type}, ${r.item_id},
          ${r.item_instance_url}, ${r.item_schema_url},
          ${tx.json(r.item_state as Parameters<typeof tx.json>[0])},
          ${tx.json(r.item_locations as unknown as Parameters<typeof tx.json>[0])},
          ${SYSTEM_USER_ID}, ${r.lifecycle_status}, ${r.created_at}, ${r.updated_at},
          now() + make_interval(secs => ${ttlSeconds}))
        ON CONFLICT (item_network, item_domain, item_type, item_id) DO UPDATE SET
          item_instance_url = EXCLUDED.item_instance_url,
          item_schema_url = EXCLUDED.item_schema_url,
          item_state = EXCLUDED.item_state,
          item_locations = EXCLUDED.item_locations,
          lifecycle_status = EXCLUDED.lifecycle_status,
          created_at = EXCLUDED.created_at,
          updated_at = EXCLUDED.updated_at,
          expires_at = EXCLUDED.expires_at`;
      if (heldSig.get(r.item_id) === signature(r)) {
        result.unchanged++;
      } else {
        changed.push(r.item_id);
        result.accepted++;
      }
    }

    // A copy whose record now fails the schema keeps its expires_at and is
    // brought down to what the source now shares (keptCopy).
    const invalidIds = schemaInvalid.map((r) => r.item_id);
    const invalidCopies = invalidIds.length === 0 ? [] : await tx<{ item_id: string; item_state: Record<string, unknown> | null; item_locations: ItemLocation[] | null }[]>`
      SELECT item_id::text AS item_id, item_state, item_locations
      FROM items
      WHERE item_network = ${exchangeId}
        AND item_domain = ${scope.item_domain} AND item_type = ${scope.item_type}
        AND item_id = ANY(${invalidIds}::uuid[])`;
    for (const copy of invalidCopies) {
      const sent = schemaInvalid.find((r) => r.item_id === copy.item_id);
      if (!sent) continue;
      const kept = keptCopy({ state: copy.item_state ?? {}, locations: copy.item_locations ?? [] }, sent);
      if (!kept) continue;
      const { state, locations } = kept;
      await tx`
        UPDATE items SET
          item_state = ${tx.json(state as Parameters<typeof tx.json>[0])},
          item_locations = ${tx.json(locations as unknown as Parameters<typeof tx.json>[0])}
        WHERE item_network = ${exchangeId}
          AND item_domain = ${scope.item_domain} AND item_type = ${scope.item_type}
          AND item_id = ${copy.item_id}`;
      changed.push(copy.item_id);
      stripped++;
    }

    if (input.complete) {
      // Not refreshed means not stored by this run, whatever the ttl of earlier
      // runs. Without the run's marker no row can be told apart as not
      // refreshed; the rows lapse at expires_at instead.
      const known = await redis.exists(runStartKey(exchangeId, input.syncRunId));
      if (known === 1) {
        // A copy whose record this run rejected as SCHEMA_INVALID or
        // INVALID_FIELDS is left to its own expires_at, not deleted here. This
        // page's records are refreshed too, though recorded only after commit.
        const keep = [
          ...storable.map((r) => r.item_id),
          ...(await redis.smembers(refreshedKey(exchangeId, input.syncRunId))),
          ...(await redis.smembers(schemaInvalidKey(exchangeId, input.syncRunId))),
        ];
        const gone = await tx<{ item_id: string }[]>`
          DELETE FROM items
          WHERE item_network = ${exchangeId}
            AND item_domain = ${scope.item_domain} AND item_type = ${scope.item_type}
            AND item_id <> ALL(${keep}::uuid[])
          RETURNING item_id::text AS item_id`;
        if (gone.length > 0) {
          await tx`
            DELETE FROM item_search
            WHERE item_network = ${exchangeId}
              AND item_domain = ${scope.item_domain} AND item_type = ${scope.item_type}
              AND item_id = ANY(${gone.map((g) => g.item_id)}::uuid[])`;
        }
        result.deleted = gone.length;
      }
    }
  });

  // Recorded after commit, so a rolled-back page refreshes nothing.
  if (storable.length > 0) {
    const key = refreshedKey(exchangeId, input.syncRunId);
    await redis.multi()
      .sadd(key, ...storable.map((r) => r.item_id))
      .expire(key, markerTtl)
      .exec();
  }

  // Queued after commit, so the worker never reads a row that was rolled back.
  // The event carries the stored key (item_network = the source exchange), so
  // the local processEvent indexes it. A lost event is caught by the sweep.
  const occurredAt = new Date().toISOString();
  for (const id of changed) {
    await redis.xadd(
      stream, '*',
      'item_network', exchangeId, 'item_domain', scope.item_domain, 'item_type', scope.item_type,
      'item_id', id, 'op', 'upsert', 'occurred_at', occurredAt,
    );
  }
  // Withdrawn fields must not be served from cached discover pages.
  if (stripped > 0) await clearResultCache(redis);
  if (input.complete) {
    await redis.del(
      runStartKey(exchangeId, input.syncRunId),
      schemaInvalidKey(exchangeId, input.syncRunId),
      refreshedKey(exchangeId, input.syncRunId),
    );
  }
  return result;
}
