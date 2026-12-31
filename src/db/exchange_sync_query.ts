import type { Sql } from 'postgres';
import type { Scope } from '../exchange/publish.js';

export type SyncRow = Scope & {
  item_id: string;
  item_state: Record<string, unknown>;
  item_locations: { lat: number; lng: number; label?: string }[];
  item_instance_url: string;
  item_schema_url: string;
  created_at: Date;
  updated_at: Date;
  lifecycle_status: string;
};

/**
 * One page of this exchange's live records of one scope, for another exchange to
 * copy, in a stable order (`item_id`). For an age-gated domain, a record is
 * shared only when its owner's age is known and above 18 (signals-dpg's
 * `isMinor` is `age <= 18`); the `users` join is made only then. Copies are
 * never read here. A minor's profile (`subject_birth_year` set) belongs to its
 * guardian's account, so the owner's age says nothing about the child: it is
 * never shared, whatever the domain. Fields are returned as stored; the caller
 * reduces them to public fields.
 */
export async function syncPage(
  sql: Sql,
  p: Scope & { ageGated: boolean; limit: number; offset: number },
): Promise<{ rows: SyncRow[]; total: number }> {
  const join = p.ageGated ? sql`JOIN users u ON u.id = i.created_by` : sql``;
  const where = sql`
    i.item_network = ${p.item_network} AND i.item_domain = ${p.item_domain} AND i.item_type = ${p.item_type}
    AND i.lifecycle_status = 'live'
    AND i.subject_birth_year IS NULL
    ${p.ageGated ? sql`AND u.age IS NOT NULL AND u.age > 18` : sql``}`;
  const rows = await sql<SyncRow[]>`
    SELECT i.item_network, i.item_domain, i.item_type, i.item_id::text AS item_id,
           i.item_state, i.item_locations, i.item_instance_url, i.item_schema_url,
           i.created_at, i.updated_at, i.lifecycle_status
    FROM items i ${join}
    WHERE ${where}
    ORDER BY i.item_id
    LIMIT ${p.limit} OFFSET ${p.offset}`;
  const [{ total }] = await sql<{ total: number }[]>`
    SELECT count(*)::int AS total FROM items i ${join} WHERE ${where}`;
  return { rows, total };
}
