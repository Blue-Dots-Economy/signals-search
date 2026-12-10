import type { Sql } from 'postgres';

const EXPIRY_BATCH = 1000;

/**
 * Deletes expired copies and their index rows, a batch at a time, until none
 * are left. Copies are the `items` rows outside the configured networks (their
 * `item_network` is the exchange they came from); only those partitions carry
 * an `expires_at` index. Returns how many copies were deleted.
 */
export async function deleteExpiredCopies(sql: Sql, localNetworks: string[]): Promise<number> {
  let total = 0;
  for (;;) {
    const [{ count }] = await sql<{ count: number }[]>`
      WITH batch AS (
        SELECT item_network, item_domain, item_type, item_id FROM items
        WHERE item_network <> ALL(${localNetworks}::text[]) AND expires_at < now()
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
    if (count < EXPIRY_BATCH) return total;
  }
}
