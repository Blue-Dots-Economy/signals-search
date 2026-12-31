import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startPostgres, sqlClient, createPartitionedItems } from '../../test/support/pg.js';
import {
  runMigrations, assertSchemaReady, assertItemsReady, ItemsNotReadyError, assertExchangeSchemaReady,
} from './migrate.js';
import { SYSTEM_USER_ID } from '../exchange/partition.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let pg: StartedPostgreSqlContainer;
let url: string;

beforeAll(async () => { pg = await startPostgres(); url = pg.getConnectionUri(); });
afterAll(async () => { await pg?.stop(); });

describe('assertSchemaReady', () => {
  it('rejects with a clear message when item_search is missing', async () => {
    await expect(assertSchemaReady(url)).rejects.toThrow(/item_search/i);
  });
  it('resolves once the schema has been migrated', async () => {
    await runMigrations(url);
    await expect(assertSchemaReady(url)).resolves.toBeUndefined();
  });

  // Deploy-order guard (#122). Signals-DPG owns this DDL, so a worker can boot
  // against a database whose item_search predates `source_updated_at` — and every
  // sweep AND every upsert references that column. Without this check the worker
  // looks healthy while each sweep tick throws and each ingest message retries to
  // the DLQ; fail fast at boot with the actionable message instead.
  it('rejects when item_search predates the source_updated_at column', async () => {
    const sql = sqlClient(url);
    try {
      await sql`ALTER TABLE item_search DROP COLUMN source_updated_at`;
      await expect(assertSchemaReady(url)).rejects.toThrow(/source_updated_at/i);
    } finally {
      await sql`ALTER TABLE item_search ADD COLUMN IF NOT EXISTS source_updated_at timestamptz`;
      await sql.end();
    }
  });
});

describe('assertItemsReady', () => {
  it('rejects with the Signals migration to apply when items.verified_fields is missing', async () => {
    const sql = sqlClient(url);
    try {
      await sql`CREATE TABLE IF NOT EXISTS items (item_id uuid)`;
      await expect(assertItemsReady(url)).rejects.toThrow(/items\.verified_fields not found.*0053/s);
      await expect(assertItemsReady(url)).rejects.toBeInstanceOf(ItemsNotReadyError);
    } finally {
      await sql.end();
    }
  });
  it('resolves once items has verified_fields', async () => {
    const sql = sqlClient(url);
    try {
      await sql`ALTER TABLE items ADD COLUMN IF NOT EXISTS verified_fields text[] NOT NULL DEFAULT '{}'`;
      await expect(assertItemsReady(url)).resolves.toBeUndefined();
    } finally {
      await sql`DROP TABLE items`;
      await sql.end();
    }
  });
});

describe('assertExchangeSchemaReady', () => {
  it('rejects with the migration name before items.expires_at and the system account exist', async () => {
    await runMigrations(url);
    await expect(assertExchangeSchemaReady(url)).rejects.toThrow(/0059_items_copies/);
  });

  it('resolves once Signals-DPG tables exist and the migration has run', async () => {
    const sql = sqlClient(url);
    try {
      await createPartitionedItems(sql);
      await runMigrations(url);
      await expect(assertExchangeSchemaReady(url)).resolves.toBeUndefined();
    } finally {
      await sql.end();
    }
  });

  it('rejects when the system account is missing', async () => {
    const sql = sqlClient(url);
    try {
      await sql`DELETE FROM users WHERE id = ${SYSTEM_USER_ID}`;
      await expect(assertExchangeSchemaReady(url)).rejects.toThrow(/system/);
    } finally {
      await runMigrations(url);
      await sql.end();
    }
  });
});
