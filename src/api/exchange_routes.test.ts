import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { startPostgres, sqlClient } from '../../test/support/pg.js';
import { runMigrations } from '../db/migrate.js';
import { loadNetworkRegistry } from '../config/network_registry.js';
import { buildServer } from './server.js';
import type { ExchangeConfig } from '../config.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Sql } from 'postgres';
import type { FastifyInstance } from 'fastify';

const N = 1024;
const ADAPTER_KEY = 'sk_exchange_adapter_key_abcdefghijklmnop';
const OTHER_KEY = 'sk_other_caller_key_abcdefghijklmnopqrs';
const SOURCE = 'exchange-b.local';
const exchange: ExchangeConfig = {
  exchangeId: 'exchange-a.local',
  adapterUserId: 'usr_adapter',
  ingestStream: 'test:exchange-item-events',
  dlqStream: 'test:exchange-item-events:dlq',
  publishMaxRecords: 3,
  expiryIntervalMs: 300_000,
};
const scope = { item_network: 'purple_dot', item_domain: 'provider', item_type: 'profile_1.0' };

let pg: StartedPostgreSqlContainer; let redisC: StartedTestContainer;
let sql: Sql; let redis: Redis; let app: FastifyInstance;

function record(id: string, state: Record<string, unknown> = { service_details: 'speech therapy' }) {
  return {
    ...scope, item_id: id, item_state: state, item_locations: [{ lat: 12.9, lng: 77.6 }],
    item_instance_url: `https://exchange-b.local/items/${id}`, item_schema_url: 'https://schema.example/profile.json',
    created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z', lifecycle_status: 'live',
  };
}

function publish(payload: Record<string, unknown>, key = ADAPTER_KEY) {
  return app.inject({ method: 'POST', url: '/v1/publish', headers: { 'x-api-key': key }, payload });
}

function page(records: unknown[], extra: Record<string, unknown> = {}) {
  return { sourceExchangeId: SOURCE, syncRunId: randomUUID(), ttlSeconds: 3600, scope, records, complete: false, ...extra };
}

async function queued(): Promise<string[]> {
  const entries = (await redis.xrange(exchange.ingestStream, '-', '+')) as [string, string[]][];
  return entries.map(([, f]) => f[f.indexOf('item_id') + 1]);
}

beforeAll(async () => {
  [pg, redisC] = await Promise.all([
    startPostgres(),
    new GenericContainer('redis:7-alpine').withExposedPorts(6379).start(),
  ]);
  await runMigrations(pg.getConnectionUri());
  sql = sqlClient(pg.getConnectionUri());
  redis = new Redis(redisC.getMappedPort(6379), redisC.getHost());
  await sql`CREATE TABLE "apikey" (id text PRIMARY KEY, key text NOT NULL, reference_id text, user_id text, enabled boolean NOT NULL DEFAULT true, expires_at timestamp, remaining integer)`;
  const hash = (k: string) => createHash('sha256').update(k).digest('base64url');
  await sql`INSERT INTO "apikey" (id,key,user_id) VALUES ('k1', ${hash(ADAPTER_KEY)}, ${exchange.adapterUserId}), ('k2', ${hash(OTHER_KEY)}, 'usr_other')`;
  const registry = await loadNetworkRegistry('test/fixtures/networks');
  app = buildServer({ deps: {
    sql, redis, registry, exchange,
    embedder: { embed: async () => [] }, rerank: { model: 'r', defaultOn: false, topN: 50 },
    cacheTtlSeconds: 0, embeddingDim: N, defaultDistanceMeters: 30000,
  } });
}, 300_000);
afterAll(async () => { await app?.close(); await redis?.quit(); await sql?.end(); await Promise.all([pg?.stop(), redisC?.stop()]); });
beforeEach(async () => {
  await sql`TRUNCATE exchange_items, exchange_item_search`;
  await redis.flushall();
});

describe('POST /v1/publish', () => {
  it('rejects a missing key with 401 and another caller with 403 FORBIDDEN_CALLER', async () => {
    const none = await app.inject({ method: 'POST', url: '/v1/publish', payload: page([]) });
    expect(none.statusCode).toBe(401);
    const other = await publish(page([]), OTHER_KEY);
    expect(other.statusCode).toBe(403);
    expect(other.json().error).toBe('FORBIDDEN_CALLER');
  });

  it('rejects records from this exchange (PUBLISH_FROM_SELF) and an unserved scope (UNSERVED_DOMAIN)', async () => {
    const self = await publish(page([], { sourceExchangeId: exchange.exchangeId }));
    expect(self.json().error).toBe('PUBLISH_FROM_SELF');
    const unserved = await publish(page([], { scope: { ...scope, item_type: 'nope_1.0' } }));
    expect(unserved.statusCode).toBe(404);
    expect(unserved.json().error).toBe('UNSERVED_DOMAIN');
  });

  it('rejects a page above EXCHANGE_PUBLISH_MAX_RECORDS', async () => {
    const res = await publish(page([1, 2, 3, 4].map(() => record(randomUUID()))));
    expect(res.statusCode).toBe(400);
  });

  it('stores new records with an expiry, public fields only, and queues them', async () => {
    const id = randomUUID();
    const res = await publish(page([record(id, { service_details: 'speech therapy', contact_phone: '987***', name: 'X', undeclared: 1 })]));
    expect(res.json()).toEqual({ accepted: 1, unchanged: 0, deleted: 0, rejected: [] });
    const [row] = await sql<{ item_state: Record<string, unknown>; ttl: number; created_by: string | null }[]>`
      SELECT item_state, created_by, extract(epoch FROM expires_at - now())::int AS ttl FROM exchange_items WHERE item_id = ${id}`;
    expect(row.item_state).toEqual({ service_details: 'speech therapy' });
    expect(row.created_by).toBeNull();
    expect(row.ttl).toBeGreaterThan(3500);
    expect(await queued()).toEqual([id]);
  });

  it('does not queue an identical record again, but moves its expiry', async () => {
    const id = randomUUID();
    await publish(page([record(id)], { ttlSeconds: 600 }));
    const again = await publish(page([record(id)], { ttlSeconds: 7200 }));
    expect(again.json()).toMatchObject({ accepted: 0, unchanged: 1 });
    expect(await queued()).toEqual([id]);
    const [{ ttl }] = await sql<{ ttl: number }[]>`SELECT extract(epoch FROM expires_at - now())::int AS ttl FROM exchange_items WHERE item_id = ${id}`;
    expect(ttl).toBeGreaterThan(7000);
  });

  it('queues a record whose fields changed', async () => {
    const id = randomUUID();
    await publish(page([record(id)]));
    const changed = await publish(page([{ ...record(id, { service_details: 'occupational therapy' }), updated_at: '2026-11-03T00:00:00Z' }]));
    expect(changed.json()).toMatchObject({ accepted: 1, unchanged: 0 });
    expect(await queued()).toEqual([id, id]);
  });

  it('lists out-of-scope and non-live records as rejected', async () => {
    const out = { ...record(randomUUID()), item_domain: 'seeker' };
    const draft = { ...record(randomUUID()), lifecycle_status: 'draft' };
    const res = await publish(page([out, draft]));
    expect(res.json().rejected.map((r: { reason: string }) => r.reason)).toEqual(['OUT_OF_SCOPE', 'NOT_LIVE']);
    expect(await sql`SELECT 1 FROM exchange_items`).toHaveLength(0);
  });

  it('with complete=true deletes the records this run did not refresh, and their index rows', async () => {
    const kept = randomUUID(); const dropped = randomUUID();
    await publish(page([record(kept), record(dropped)], { complete: true }));
    await sql`INSERT INTO exchange_item_search (exchange_id, item_network, item_domain, item_type, item_id, lifecycle_status)
      VALUES (${SOURCE}, ${scope.item_network}, ${scope.item_domain}, ${scope.item_type}, ${dropped}, 'live')`;
    // Rows of an earlier run expire before this run's start + ttl.
    await sql`UPDATE exchange_items SET expires_at = now() + interval '10 minutes'`;

    const run = randomUUID();
    await publish(page([record(kept)], { syncRunId: run }));
    const last = await publish(page([], { syncRunId: run, complete: true }));
    expect(last.json().deleted).toBe(1);
    const left = await sql<{ item_id: string }[]>`SELECT item_id::text AS item_id FROM exchange_items`;
    expect(left.map((r) => r.item_id)).toEqual([kept]);
    expect(await sql`SELECT 1 FROM exchange_item_search WHERE item_id = ${dropped}`).toHaveLength(0);
  });

  it('keeps other exchanges\' rows on a complete run', async () => {
    const other = randomUUID();
    await publish(page([record(other)], { sourceExchangeId: 'exchange-c.local' }));
    await sql`UPDATE exchange_items SET expires_at = now() + interval '1 minute'`;
    const res = await publish(page([], { complete: true }));
    expect(res.json().deleted).toBe(0);
    expect(await sql`SELECT 1 FROM exchange_items WHERE item_id = ${other}`).toHaveLength(1);
  });
});

describe('DELETE /v1/exchanges/:exchangeId/records', () => {
  it('deletes only that exchange\'s copies and index rows', async () => {
    const b = randomUUID(); const c = randomUUID();
    await publish(page([record(b)]));
    await publish(page([record(c)], { sourceExchangeId: 'exchange-c.local' }));
    await sql`INSERT INTO exchange_item_search (exchange_id, item_network, item_domain, item_type, item_id, lifecycle_status)
      VALUES (${SOURCE}, ${scope.item_network}, ${scope.item_domain}, ${scope.item_type}, ${b}, 'live')`;
    await redis.set('search:cached-page', '{}');

    const res = await app.inject({ method: 'DELETE', url: `/v1/exchanges/${SOURCE}/records`, headers: { 'x-api-key': ADAPTER_KEY } });
    expect(res.json()).toEqual({ deleted: 1 });
    const left = await sql<{ exchange_id: string }[]>`SELECT exchange_id FROM exchange_items`;
    expect(left.map((r) => r.exchange_id)).toEqual(['exchange-c.local']);
    expect(await sql`SELECT 1 FROM exchange_item_search`).toHaveLength(0);
    expect(await redis.get('search:cached-page')).toBeNull();
  });

  it('403 for a caller other than the Adapter', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/v1/exchanges/${SOURCE}/records`, headers: { 'x-api-key': OTHER_KEY } });
    expect(res.statusCode).toBe(403);
  });
});

describe('without exchange', () => {
  it('does not register publish or purge', async () => {
    const plain = buildServer({ deps: {
      sql, redis, registry: await loadNetworkRegistry('test/fixtures/networks'),
      embedder: { embed: async () => [] }, rerank: { model: 'r', defaultOn: false, topN: 50 },
      cacheTtlSeconds: 0, embeddingDim: N, defaultDistanceMeters: 30000,
    } });
    const res = await plain.inject({ method: 'POST', url: '/v1/publish', headers: { 'x-api-key': ADAPTER_KEY }, payload: page([]) });
    expect(res.statusCode).toBe(404);
    await plain.close();
  });
});
