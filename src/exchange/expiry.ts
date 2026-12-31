import type { Sql } from 'postgres';

const EXPIRY_BATCH = 1000;

/**
 * The networks `items` has a partition for that are not configured here: the
 * exchanges copies came from. Read from the catalog, so finding them never
 * scans the local partitions.
 */
async function copyNetworks(sql: Sql, localNetworks: string[]): Promise<string[]> {
  const rows = await sql<{ bound: string }[]>`
    SELECT pg_get_expr(child.relpartbound, child.oid) AS bound
    FROM pg_inherits i
    JOIN pg_class child ON child.oid = i.inhrelid
    JOIN pg_class parent ON parent.oid = i.inhparent
    JOIN pg_namespace ns ON ns.oid = parent.relnamespace AND ns.nspname = current_schema()
    WHERE parent.relname = 'items'`;
  const local = new Set(localNetworks);
  return rows
    .map((r) => /^FOR VALUES IN \('((?:[^']|'')*)'\)$/.exec(r.bound)?.[1]?.replace(/''/g, "'"))
    .filter((network): network is string => network !== undefined && !local.has(network));
}

/**
 * Deletes expired copies and their index rows, a batch at a time, until none
 * are left. Copies are the `items` rows outside the configured networks (their
 * `item_network` is the exchange they came from). Each copy partition is read
 * on its own, by its `expires_at` index; local partitions are never scanned.
 * Returns how many copies were deleted.
 */
export async function deleteExpiredCopies(sql: Sql, localNetworks: string[]): Promise<number> {
  let total = 0;
  for (const network of await copyNetworks(sql, localNetworks)) {
    for (;;) {
      const [{ count }] = await sql<{ count: number }[]>`
        WITH batch AS (
          SELECT item_network, item_domain, item_type, item_id FROM items
          WHERE item_network = ${network} AND expires_at < now()
          LIMIT ${EXPIRY_BATCH}
        ), gone AS (
          DELETE FROM items i USING batch b
          WHERE i.item_network = b.item_network AND i.item_domain = b.item_domain
            AND i.item_type = b.item_type AND i.item_id = b.item_id
          RETURNING i.item_network, i.item_domain, i.item_type, i.item_id
        ), unindexed AS (
          DELETE FROM item_search s USING gone g
          WHERE s.item_network = g.item_network AND s.item_domain = g.item_domain
            AND s.item_type = g.item_type AND s.item_id = g.item_id
        )
        SELECT count(*)::int AS count FROM gone`;
      total += count;
      if (count < EXPIRY_BATCH) break;
    }
  }
  return total;
}
