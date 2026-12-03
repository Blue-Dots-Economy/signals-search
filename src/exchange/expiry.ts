import type { Sql } from 'postgres';

const EXPIRY_BATCH = 1000;

/** Deletes expired copies and their index rows, a batch at a time, until none
 *  are left. Returns how many copies were deleted. */
export async function deleteExpiredCopies(sql: Sql): Promise<number> {
  let total = 0;
  for (;;) {
    const [{ count }] = await sql<{ count: number }[]>`
      WITH gone AS (
        DELETE FROM exchange_items
        WHERE ctid IN (SELECT ctid FROM exchange_items WHERE expires_at < now() LIMIT ${EXPIRY_BATCH})
        RETURNING exchange_id, item_network, item_domain, item_type, item_id
      ), unindexed AS (
        DELETE FROM exchange_item_search s USING gone g
        WHERE s.exchange_id = g.exchange_id AND s.item_network = g.item_network
          AND s.item_domain = g.item_domain AND s.item_type = g.item_type AND s.item_id = g.item_id
      )
      SELECT count(*)::int AS count FROM gone`;
    total += count;
    if (count < EXPIRY_BATCH) return total;
  }
}

/** Deletes every copy held from one exchange, with its index rows. Returns how
 *  many copies were deleted. */
export async function deleteExchangeCopies(sql: Sql, exchangeId: string): Promise<number> {
  return sql.begin(async (tx) => {
    await tx`DELETE FROM exchange_item_search WHERE exchange_id = ${exchangeId}`;
    const res = await tx`DELETE FROM exchange_items WHERE exchange_id = ${exchangeId}`;
    return res.count;
  });
}
