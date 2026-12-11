import { describe, it, expect, afterAll } from 'vitest';
import { startPostgres, sqlClient, createPartitionedItems } from '../../test/support/pg.js';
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

  it('leaves a database without Signals-DPG tables alone (no items, no "user")', async () => {
    const sql = sqlClient(pg.getConnectionUri());
    try {
      const [{ items }] = await sql<{ items: string | null }[]>`SELECT to_regclass('public.items')::text AS items`;
      expect(items).toBeNull();
    } finally {
      await sql.end();
    }
  });

  it('adds items.expires_at and the system user when Signals-DPG tables exist', async () => {
    const sql = sqlClient(pg.getConnectionUri());
    try {
      await createPartitionedItems(sql);
      await runMigrations(pg.getConnectionUri());
      const [col] = await sql<{ is_nullable: string }[]>`
        SELECT is_nullable FROM information_schema.columns WHERE table_name = 'items' AND column_name = 'expires_at'`;
      expect(col?.is_nullable).toBe('YES');
      const [owner] = await sql<{ is_nullable: string }[]>`
        SELECT is_nullable FROM information_schema.columns WHERE table_name = 'items' AND column_name = 'created_by'`;
      expect(owner?.is_nullable).toBe('NO');
      expect(await sql`SELECT 1 FROM "user" WHERE id = 'system'`).toHaveLength(1);
    } finally {
      await sql.end();
    }
  });

  it('is idempotent (safe to run twice)', async () => {
    await expect(runMigrations(pg.getConnectionUri())).resolves.not.toThrow();
  });
});
