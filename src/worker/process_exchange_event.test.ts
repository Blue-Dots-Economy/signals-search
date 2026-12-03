import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { startPostgres, sqlClient } from '../../test/support/pg.js';
import { runMigrations } from '../db/migrate.js';
import { processExchangeEvent } from './process_exchange_event.js';
import { runExchangeSweep, sweepExchangeOrphans } from '../ingest/sweep.js';
import { deleteExpiredCopies } from '../exchange/expiry.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Sql } from 'postgres';

const N = 1024;
const scope = { item_network: 'purple_dot', item_domain: 'provider', item_type: 'profile_1.0' };
const fields = [{ path: 'service_details', weight: 1 }];
const fieldsFor = () => fields;
let pg: StartedPostgreSqlContainer; let sql: Sql;
let embedCalls = 0;
const embedder = { embed: async (t: string[]) => { embedCalls++; return t.map(() => { const v = Array(N).fill(0); v[0] = 1; return v; }); } };

async function copy(exchangeId: string, id: string, opts: { details?: string; expires?: string; updated?: string } = {}) {
  await sql`INSERT INTO exchange_items
    (exchange_id, item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url, item_state, item_locations, lifecycle_status, updated_at, expires_at)
    VALUES (${exchangeId}, ${scope.item_network}, ${scope.item_domain}, ${scope.item_type}, ${id}, 'u', 's',
      ${sql.json({ service_details: opts.details ?? 'speech therapy' })}, ${sql.json([{ lat: 12.9, lng: 77.6 }])}, 'live',
      ${opts.updated ?? '2026-11-02T00:00:00Z'}, ${sql.unsafe(opts.expires ?? "now() + interval '1 hour'")})
    ON CONFLICT (exchange_id, item_network, item_domain, item_type, item_id) DO UPDATE SET
      item_state = EXCLUDED.item_state, updated_at = EXCLUDED.updated_at, expires_at = EXCLUDED.expires_at`;
}

function event(exchangeId: string | undefined, id: string, op: 'upsert' | 'delete' = 'upsert') {
  return { ...scope, item_id: id, op, occurred_at: new Date().toISOString(), exchange_id: exchangeId };
}

const run = (e: ReturnType<typeof event>) =>
  processExchangeEvent({ event: e, sql, dim: N, embedder, fieldsFor, modelVersion: 'm@1024' });

beforeAll(async () => {
  pg = await startPostgres(); await runMigrations(pg.getConnectionUri()); sql = sqlClient(pg.getConnectionUri());
}, 300_000);
afterAll(async () => { await sql?.end(); await pg?.stop(); });
beforeEach(async () => { await sql`TRUNCATE exchange_items, exchange_item_search`; embedCalls = 0; });

describe('processExchangeEvent', () => {
  it('indexes a copy into exchange_item_search under its exchange', async () => {
    const id = randomUUID();
    await copy('exchange-b.local', id);
    await run(event('exchange-b.local', id));
    const rows = await sql<{ exchange_id: string; has_vec: boolean; has_geo: boolean }[]>`
      SELECT exchange_id, embedding IS NOT NULL AS has_vec, geo IS NOT NULL AS has_geo FROM exchange_item_search WHERE item_id = ${id}`;
    expect(rows).toEqual([{ exchange_id: 'exchange-b.local', has_vec: true, has_geo: true }]);
    expect(embedCalls).toBe(1);
  });

  it('does not embed again when the content is unchanged', async () => {
    const id = randomUUID();
    await copy('exchange-b.local', id);
    await run(event('exchange-b.local', id));
    await run(event('exchange-b.local', id));
    expect(embedCalls).toBe(1);
  });

  it('keeps copies of the same item id from two exchanges apart', async () => {
    const id = randomUUID();
    await copy('exchange-b.local', id);
    await copy('exchange-c.local', id, { details: 'physiotherapy' });
    await run(event('exchange-b.local', id));
    await run(event('exchange-c.local', id));
    expect(await sql`SELECT 1 FROM exchange_item_search WHERE item_id = ${id}`).toHaveLength(2);
  });

  it('deletes the index row on a delete event', async () => {
    const id = randomUUID();
    await copy('exchange-b.local', id);
    await run(event('exchange-b.local', id));
    await run(event('exchange-b.local', id, 'delete'));
    expect(await sql`SELECT 1 FROM exchange_item_search`).toHaveLength(0);
  });

  it('throws on an event without exchange_id, so it retries and is dead-lettered', async () => {
    await expect(run(event(undefined, randomUUID()))).rejects.toThrow(/exchange_id/);
  });
});

describe('runExchangeSweep / sweepExchangeOrphans', () => {
  it('indexes a copy whose event was lost, and re-indexes one changed since', async () => {
    const lost = randomUUID(); const changed = randomUUID();
    await copy('exchange-b.local', changed);
    await run(event('exchange-b.local', changed));
    await copy('exchange-b.local', lost);
    await copy('exchange-b.local', changed, { details: 'physiotherapy', updated: '2026-11-05T00:00:00Z' });
    embedCalls = 0;

    const n = await runExchangeSweep({ sql, dim: N, embedder, fieldsFor, modelVersion: 'm@1024', batchSize: 10 });
    expect(n).toBe(2);
    expect(embedCalls).toBe(2);
    expect(await runExchangeSweep({ sql, dim: N, embedder, fieldsFor, modelVersion: 'm@1024', batchSize: 10 })).toBe(0);
  });

  it('skips expired copies', async () => {
    await copy('exchange-b.local', randomUUID(), { expires: "now() - interval '1 minute'" });
    expect(await runExchangeSweep({ sql, dim: N, embedder, fieldsFor, modelVersion: 'm@1024', batchSize: 10 })).toBe(0);
  });

  it('deletes index rows whose copy is gone', async () => {
    const id = randomUUID();
    await copy('exchange-b.local', id);
    await run(event('exchange-b.local', id));
    await sql`DELETE FROM exchange_items`;
    expect(await sweepExchangeOrphans(sql)).toBe(1);
  });
});

describe('deleteExpiredCopies', () => {
  it('deletes expired copies and their index rows, keeping the rest', async () => {
    const expired = randomUUID(); const live = randomUUID();
    await copy('exchange-b.local', expired);
    await copy('exchange-b.local', live);
    await run(event('exchange-b.local', expired));
    await run(event('exchange-b.local', live));
    await sql`UPDATE exchange_items SET expires_at = now() - interval '1 second' WHERE item_id = ${expired}`;

    expect(await deleteExpiredCopies(sql)).toBe(1);
    const copies = await sql<{ item_id: string }[]>`SELECT item_id::text AS item_id FROM exchange_items`;
    const index = await sql<{ item_id: string }[]>`SELECT item_id::text AS item_id FROM exchange_item_search`;
    expect(copies.map((r) => r.item_id)).toEqual([live]);
    expect(index.map((r) => r.item_id)).toEqual([live]);
  });

  it('works through more than one batch', async () => {
    await sql`INSERT INTO exchange_items (exchange_id, item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url, lifecycle_status, expires_at)
      SELECT 'exchange-b.local', ${scope.item_network}, ${scope.item_domain}, ${scope.item_type}, gen_random_uuid(), 'u', 's', 'live', now() - interval '1 minute'
      FROM generate_series(1, 2500)`;
    expect(await deleteExpiredCopies(sql)).toBe(2500);
  });
});
