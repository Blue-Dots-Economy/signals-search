import { describe, it, expect, afterAll } from 'vitest';
import { startPostgres, sqlClient } from '../../test/support/pg.js';
import { runMigrations } from './migrate.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let pg: StartedPostgreSqlContainer;
afterAll(async () => { await pg?.stop(); });

describe('runMigrations', () => {
  it('creates item_search with vector + geography columns', async () => {
    pg = await startPostgres();
    const url = pg.getConnectionUri();
    await runMigrations(url);
    const sql = sqlClient(url);
    const cols = await sql<{ column_name: string; udt_name: string }[]>`
      SELECT column_name, udt_name FROM information_schema.columns
      WHERE table_name = 'item_search'`;
    const byName = Object.fromEntries(cols.map((c) => [c.column_name, c.udt_name]));
    expect(byName['embedding']).toBe('vector');
    expect(byName['geo']).toBe('geography');
    await sql.end();
  });

  it('creates exchange_items and exchange_item_search keyed by exchange_id', async () => {
    const sql = sqlClient(pg.getConnectionUri());
    try {
      const keys = await sql<{ table_name: string; column_name: string }[]>`
        SELECT kcu.table_name, kcu.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu USING (constraint_name, table_name)
        WHERE tc.constraint_type = 'PRIMARY KEY'
          AND tc.table_name IN ('exchange_items', 'exchange_item_search')
        ORDER BY kcu.table_name, kcu.ordinal_position`;
      const keyOf = (t: string) => keys.filter((k) => k.table_name === t).map((k) => k.column_name);
      const expected = ['exchange_id', 'item_network', 'item_domain', 'item_type', 'item_id'];
      expect(keyOf('exchange_items')).toEqual(expected);
      expect(keyOf('exchange_item_search')).toEqual(expected);

      const cols = await sql<{ column_name: string; udt_name: string; is_nullable: string }[]>`
        SELECT column_name, udt_name, is_nullable FROM information_schema.columns
        WHERE table_name = 'exchange_items'`;
      const byName = Object.fromEntries(cols.map((c) => [c.column_name, c]));
      expect(byName['expires_at']?.is_nullable).toBe('NO');
      expect(byName['created_by']?.is_nullable).toBe('YES');
    } finally {
      await sql.end();
    }
  });

  it('is idempotent (safe to run twice)', async () => {
    await expect(runMigrations(pg.getConnectionUri())).resolves.not.toThrow();
  });
});
