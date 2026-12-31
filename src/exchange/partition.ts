import { createHash } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';

/** Owner of every copied record: a service account seeded by Signals-DPG
 *  migration 0059_items_copies (its `SYSTEM_USER_ID`, the same id). */
export const SYSTEM_USER_ID = '00000000-0000-4000-8000-000000000001';

/** An exchange id this exchange cannot store copies under. */
export class InvalidExchangeIdError extends Error {}

const MAX_PARTITION_KEY_LENGTH = 120;
// Serialises partition creation between concurrent publishes (any key works;
// it only has to be the same in every signals-search process).
const PARTITION_LOCK_KEY = 'signals-search:items-partitions';

/**
 * Partition table name, identical to Signals-DPG's `buildPartitionTableName`
 * (packages/database/src/utils/partition_by_type.ts) so both services name an
 * exchange's partitions the same way: lower-cased, non-alphanumerics dropped,
 * parts joined by `_`, prefixed `i_p_`, cut to 63 characters.
 */
export function itemPartitionName(values: string[]): string {
  const parts = values.map((v) => v.toLowerCase().replace(/[^a-z0-9]+/g, '')).filter(Boolean);
  const base = parts.join('_') || 'value';
  const prefix = 'i_p_';
  return `${prefix}${base.slice(0, Math.max(1, 63 - prefix.length))}`;
}

function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function ident(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function boundFor(value: string): string {
  return `FOR VALUES IN (${literal(value)})`;
}

type Binding = { parent: string | null; bound: string | null };

/** What a table of this name is today: a partition of `parent` with `bound`, a
 *  table that is not a partition, or absent (undefined). */
async function bindingOf(tx: Sql | TransactionSql, table: string): Promise<Binding | undefined> {
  const rows = await tx<Binding[]>`
    SELECT parent.relname AS parent, pg_get_expr(child.relpartbound, child.oid) AS bound
    FROM pg_class child
    JOIN pg_namespace ns ON ns.oid = child.relnamespace AND ns.nspname = current_schema()
    LEFT JOIN pg_inherits i ON i.inhrelid = child.oid
    LEFT JOIN pg_class parent ON parent.oid = i.inhparent
    WHERE child.relname = ${table}`;
  return rows[0];
}

/** Creates `table` as the partition of `parent` for `value` unless it exists;
 *  refuses a table of that name bound to anything else. */
async function ensurePartition(
  tx: TransactionSql, parent: string, table: string, value: string, subpartition: string,
): Promise<void> {
  const existing = await bindingOf(tx, table);
  if (existing) {
    if (existing.parent !== parent || existing.bound !== boundFor(value)) {
      throw new InvalidExchangeIdError(
        `partition ${table} already holds ${existing.bound ?? 'another table'}${existing.parent ? ` of ${existing.parent}` : ''}, not ${literal(value)}`,
      );
    }
    return;
  }
  await tx.unsafe(`CREATE TABLE ${ident(table)} PARTITION OF ${ident(parent)} ${boundFor(value)} ${subpartition}`);
}

/**
 * Makes sure `items` has a partition for copies from `exchangeId` in `domain`:
 * `i_p_<exchange>` (by domain) and the leaf `i_p_<exchange>_<domain>`, with an
 * index on the leaf's `expires_at` for the expiry job. Safe under concurrent
 * publishes. Throws InvalidExchangeIdError when a partition of that name already
 * belongs to another value (two ids that differ only in punctuation, or an id
 * that names a local network's partition).
 */
export async function ensureCopyPartition(sql: Sql, exchangeId: string, domain: string): Promise<void> {
  for (const [value, label] of [[exchangeId, 'exchange id'], [domain, 'domain']] as const) {
    if (!value.trim() || value.length > MAX_PARTITION_KEY_LENGTH) {
      throw new InvalidExchangeIdError(`${label} must be 1 to ${MAX_PARTITION_KEY_LENGTH} characters`);
    }
  }
  const networkTable = itemPartitionName([exchangeId]);
  const leafTable = itemPartitionName([exchangeId, domain]);
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${PARTITION_LOCK_KEY}))`;
    await ensurePartition(tx, 'items', networkTable, exchangeId, 'PARTITION BY LIST (item_domain)');
    await ensurePartition(tx, networkTable, leafTable, domain, '');
    const index = `ie_${createHash('sha256').update(leafTable).digest('hex').slice(0, 24)}`;
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS ${ident(index)} ON ${ident(leafTable)} (expires_at)`);
  });
}

/**
 * Deletes every copy from `exchangeId` with its index rows: the item_search rows
 * first (no foreign key), then the exchange's partitions are detached and
 * dropped. Rows of that network outside its partition (none are expected) are
 * deleted. The caller has refused local network ids and this exchange's id.
 * Returns how many copies were deleted.
 */
export async function dropCopyPartition(sql: Sql, exchangeId: string): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await dropCopyPartitionOnce(sql, exchangeId);
    } catch (err) {
      if ((err as { code?: string }).code !== LOCK_NOT_AVAILABLE || attempt >= PURGE_LOCK_ATTEMPTS) throw err;
      await new Promise((resolve) => setTimeout(resolve, PURGE_LOCK_RETRY_MS * attempt));
    }
  }
}

// DETACH and DROP lock the whole items table. Waiting behind a long query would
// queue every other items query behind the purge, so the lock is given up after
// a short wait and the purge is tried again.
const PURGE_LOCK_TIMEOUT = '2s';
const PURGE_LOCK_ATTEMPTS = 5;
const PURGE_LOCK_RETRY_MS = 1000;
const LOCK_NOT_AVAILABLE = '55P03';

async function dropCopyPartitionOnce(sql: Sql, exchangeId: string): Promise<number> {
  const networkTable = itemPartitionName([exchangeId]);
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL lock_timeout = '${PURGE_LOCK_TIMEOUT}'`);
    const [{ count }] = await tx<{ count: number }[]>`
      SELECT count(*)::int AS count FROM items WHERE item_network = ${exchangeId}`;
    await tx`DELETE FROM item_search WHERE item_network = ${exchangeId}`;
    const binding = await bindingOf(tx, networkTable);
    if (binding && binding.parent === 'items' && binding.bound === boundFor(exchangeId)) {
      await tx.unsafe(`ALTER TABLE items DETACH PARTITION ${ident(networkTable)}`);
      await tx.unsafe(`DROP TABLE ${ident(networkTable)}`);
    } else {
      await tx`DELETE FROM items WHERE item_network = ${exchangeId}`;
    }
    return count;
  });
}
