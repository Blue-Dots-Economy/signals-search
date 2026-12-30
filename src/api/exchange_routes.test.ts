import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { startPostgres, sqlClient, createPartitionedItems, createLocalItemPartition } from '../../test/support/pg.js';
import { runMigrations } from '../db/migrate.js';
import { loadNetworkRegistry, type NetworkRegistry } from '../config/network_registry.js';
import { ItemSearchRepo } from '../db/item_search_repo.js';
import { processEvent } from '../worker/process_event.js';
import { deleteExpiredCopies } from '../exchange/expiry.js';
import { runStartKey, schemaInvalidKey } from '../exchange/publish.js';
import type { ItemEvent } from '../ingest/stream_consumer.js';
import { buildServer } from './server.js';
import type { ExchangeConfig } from '../config.js';
import { adapterTokens, adapterTokenConfig } from '../../test/support/adapter_token.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Sql } from 'postgres';
import type { FastifyInstance } from 'fastify';

const N = 1024;
const ADAPTER_KEY = 'sk_exchange_adapter_key_abcdefghijklmnop';
const OTHER_KEY = 'sk_other_caller_key_abcdefghijklmnopqrs';
const SOURCE = 'exchange-b.local';
const exchange: ExchangeConfig = {
  exchangeId: 'exchange-a.local',
  adapterToken: adapterTokenConfig,
  networkId: 'purple_dot',
  ingestStream: 'test:item-events',
  publishMaxRecords: 3,
  expiryIntervalMs: 300_000,
};
const scope = { item_network: 'purple_dot', item_domain: 'provider', item_type: 'profile_1.0' };

let pg: StartedPostgreSqlContainer; let redisC: StartedTestContainer;
let sql: Sql; let redis: Redis; let app: FastifyInstance; let registry: NetworkRegistry;
let tokens: Awaited<ReturnType<typeof adapterTokens>>; let bearer: string;
const LOCAL_ID = '99999999-9999-4999-8999-999999999999';

function record(id: string, state: Record<string, unknown> = { service_details: 'speech therapy' }) {
  return {
    ...scope, item_id: id, item_state: state, item_locations: [{ lat: 12.9, lng: 77.6 }],
    item_instance_url: `https://exchange-b.local/items/${id}`, item_schema_url: 'https://schema.example/profile.json',
    created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z', lifecycle_status: 'live',
  };
}

function publish(payload: Record<string, unknown>, headers: Record<string, string> = { authorization: `Bearer ${bearer}` }) {
  return app.inject({ method: 'POST', url: '/v1/publish', headers, payload });
}

function page(records: unknown[], extra: Record<string, unknown> = {}) {
  return { sourceExchangeId: SOURCE, syncRunId: randomUUID(), ttlSeconds: 3600, scope, records, complete: false, ...extra };
}

async function events(): Promise<Record<string, string>[]> {
  const entries = (await redis.xrange(exchange.ingestStream, '-', '+')) as [string, string[]][];
  return entries.map(([, f]) => Object.fromEntries(f.flatMap((v, i) => (i % 2 === 0 ? [[v, f[i + 1]]] : []))));
}

async function queued(): Promise<string[]> {
  return (await events()).map((e) => e.item_id);
}

async function partitions(): Promise<string[]> {
  const rows = await sql<{ relname: string }[]>`
    SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid ORDER BY c.relname`;
  return rows.map((r) => r.relname);
}

beforeAll(async () => {
  [pg, redisC] = await Promise.all([
    startPostgres(),
    new GenericContainer('redis:7-alpine').withExposedPorts(6379).start(),
  ]);
  sql = sqlClient(pg.getConnectionUri());
  await createPartitionedItems(sql);
  await runMigrations(pg.getConnectionUri());
  await createLocalItemPartition(sql, 'purple_dot', 'provider');
  await sql`INSERT INTO "user" (id, name, email) VALUES ('user-1', 'U', 'u@x')`;
  redis = new Redis(redisC.getMappedPort(6379), redisC.getHost());
  await sql`CREATE TABLE "apikey" (id text PRIMARY KEY, key text NOT NULL, reference_id text, user_id text, enabled boolean NOT NULL DEFAULT true, expires_at timestamp, remaining integer)`;
  const hash = (k: string) => createHash('sha256').update(k).digest('base64url');
  await sql`INSERT INTO "apikey" (id,key,user_id) VALUES ('k1', ${hash(ADAPTER_KEY)}, 'usr_adapter'), ('k2', ${hash(OTHER_KEY)}, 'usr_other')`;
  registry = await loadNetworkRegistry('test/fixtures/networks', { exchangeNetworkId: exchange.networkId });
  tokens = await adapterTokens();
  bearer = await tokens.sign();
  app = buildServer({ deps: {
    sql, redis, registry, exchange, adapterToken: tokens.verifier,
    embedder: { embed: async () => [] }, rerank: { model: 'r', defaultOn: false, topN: 50 },
    cacheTtlSeconds: 0, embeddingDim: N, defaultDistanceMeters: 30000,
  } });
}, 300_000);
afterAll(async () => { await app?.close(); await redis?.quit(); await sql?.end(); await Promise.all([pg?.stop(), redisC?.stop()]); });
beforeEach(async () => {
  await sql`TRUNCATE items, item_search`;
  await sql`INSERT INTO items (item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url, created_by, lifecycle_status)
    VALUES ('purple_dot', 'provider', 'profile_1.0', ${LOCAL_ID}, 'u', 's', 'user-1', 'live')`;
  await redis.flushall();
});

describe('POST /v1/publish', () => {
  it('accepts only the Adapter token: any x-api-key, even the Adapter user\'s, gets 403 FORBIDDEN_CALLER', async () => {
    for (const key of [ADAPTER_KEY, OTHER_KEY]) {
      const res = await publish(page([]), { 'x-api-key': key });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('FORBIDDEN_CALLER');
    }
    expect(await queued()).toEqual([]);
  });

  it('refuses no credentials, an unknown key, and a bad, wrong-client, expired or wrongly signed token with 401', async () => {
    const bad: Record<string, string>[] = [
      {},
      { 'x-api-key': 'sk_unknown' },
      { authorization: 'Bearer not-a-jwt' },
      { authorization: `Bearer ${await tokens.sign({ azp: 'aggregator-dpg' })}` },
      { authorization: `Bearer ${await tokens.sign({ azp: 'exchange-adapter' }, { expiresAt: Math.floor(Date.now() / 1000) - 60 })}` },
      { authorization: `Bearer ${await tokens.sign({ azp: 'exchange-adapter' }, { signWith: 'stranger' })}` },
      // A bad token is never rescued by a valid key beside it.
      { authorization: 'Bearer not-a-jwt', 'x-api-key': ADAPTER_KEY },
    ];
    for (const headers of bad) {
      const res = await publish(page([]), headers);
      expect(res.statusCode, JSON.stringify(headers)).toBe(401);
      expect(res.json().error).toBe('UNAUTHORIZED');
    }
    const purge = await app.inject({ method: 'DELETE', url: `/v1/exchanges/${SOURCE}/records`, headers: { authorization: 'Bearer not-a-jwt' } });
    expect(purge.statusCode).toBe(401);
  });

  it('accepts the Adapter token', async () => {
    expect((await publish(page([]))).statusCode).toBe(200);
  });

  it('rejects records from this exchange (PUBLISH_FROM_SELF) and an unserved scope (UNSERVED_DOMAIN)', async () => {
    const self = await publish(page([], { sourceExchangeId: exchange.exchangeId }));
    expect(self.json().error).toBe('PUBLISH_FROM_SELF');
    const unserved = await publish(page([], { scope: { ...scope, item_type: 'nope_1.0' } }));
    expect(unserved.statusCode).toBe(404);
    expect(unserved.json().error).toBe('UNSERVED_DOMAIN');
  });

  it('refuses copies for a network other than the exchange network, though it is served here', async () => {
    const otherExchange = buildServer({ deps: {
      sql, redis, registry, exchange: { ...exchange, networkId: 'other_dot' }, adapterToken: tokens.verifier,
      embedder: { embed: async () => [] }, rerank: { model: 'r', defaultOn: false, topN: 50 },
      cacheTtlSeconds: 0, embeddingDim: N, defaultDistanceMeters: 30000,
    } });
    try {
      const res = await otherExchange.inject({
        method: 'POST', url: '/v1/publish', headers: { authorization: `Bearer ${bearer}` }, payload: page([record(randomUUID())]),
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('UNSERVED_DOMAIN');
      expect(await sql`SELECT 1 FROM items WHERE item_network = ${SOURCE}`).toHaveLength(0);
    } finally {
      await otherExchange.close();
    }
  });

  it('rejects a page above EXCHANGE_PUBLISH_MAX_RECORDS', async () => {
    const res = await publish(page([1, 2, 3, 4].map(() => record(randomUUID()))));
    expect(res.statusCode).toBe(400);
  });

  it('stores a copy without location labels, keeping its coordinates (R1.6)', async () => {
    const id = randomUUID();
    const labelled = { ...record(id), item_locations: [{ lat: 12.9, lng: 77.6, label: '4th Cross, Koramangala' }] };
    expect((await publish(page([labelled]))).json()).toMatchObject({ accepted: 1 });
    const [row] = await sql<{ item_locations: unknown }[]>`SELECT item_locations FROM items WHERE item_id = ${id}`;
    expect(row.item_locations).toEqual([{ lat: 12.9, lng: 77.6 }]);
  });

  it('rejects a record the target schema does not accept and stores the rest of the page (R1.9)', async () => {
    const good = randomUUID(); const badEnum = randomUUID(); const noRequired = randomUUID();
    const res = await publish(page([
      // contact_phone is required but private: never shared, so it may be absent.
      record(good, { service_details: 'speech therapy', provider_category: 'Private' }),
      record(badEnum, { service_details: 'speech therapy', provider_category: 'Hospital' }),
      record(noRequired, { provider_category: 'NGO' }),
    ]));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      accepted: 1, unchanged: 0, deleted: 0,
      rejected: [
        { item_id: badEnum, reason: 'SCHEMA_INVALID', fields: ['provider_category: not an allowed value'] },
        { item_id: noRequired, reason: 'SCHEMA_INVALID', fields: ['service_details: required'] },
      ],
    });
    const stored = await sql<{ item_id: string }[]>`
      SELECT item_id::text AS item_id FROM items WHERE item_id IN (${good}, ${badEnum}, ${noRequired})`;
    expect(stored.map((r) => r.item_id)).toEqual([good]);
  });

  it('keeps a mask a mapping put into a public field, even one with an enum (R1.9 G9)', async () => {
    const id = randomUUID();
    const res = await publish(page([record(id, { service_details: 'speech therapy', provider_category: 'P***' })]));
    expect(res.json()).toMatchObject({ accepted: 1, rejected: [] });
    const [row] = await sql<{ item_state: Record<string, unknown> }[]>`SELECT item_state FROM items WHERE item_id = ${id}`;
    expect(row.item_state).toEqual({ service_details: 'speech therapy', provider_category: 'P***' });
  });

  it('stores new records in items under the source exchange, owned by system, with an expiry, and queues them', async () => {
    const id = randomUUID();
    const res = await publish(page([record(id, { service_details: 'speech therapy', contact_phone: '987***', name: 'X', undeclared: 1 })]));
    expect(res.json()).toEqual({ accepted: 1, unchanged: 0, deleted: 0, rejected: [] });
    const [row] = await sql<{ item_network: string; item_state: Record<string, unknown>; ttl: number; created_by: string; part: string }[]>`
      SELECT item_network, item_state, created_by, tableoid::regclass::text AS part,
             extract(epoch FROM expires_at - now())::int AS ttl
      FROM items WHERE item_id = ${id}`;
    expect(row.item_network).toBe(SOURCE);
    expect(row.part).toBe('i_p_exchangeblocal_provider');
    expect(row.item_state).toEqual({ service_details: 'speech therapy' });
    expect(row.created_by).toBe('system');
    expect(row.ttl).toBeGreaterThan(3500);
    const [event] = await events();
    expect(event).toMatchObject({ item_id: id, item_network: SOURCE, item_domain: 'provider', op: 'upsert' });
    expect(event).not.toHaveProperty('exchange_id');
  });

  it('creates the exchange partition once, with an expires_at index on the leaf', async () => {
    await Promise.all([publish(page([record(randomUUID())])), publish(page([record(randomUUID())]))]);
    await publish(page([record(randomUUID())]));
    expect(await partitions()).toEqual(expect.arrayContaining(['i_p_exchangeblocal', 'i_p_exchangeblocal_provider']));
    const [{ count }] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM pg_indexes
      WHERE tablename = 'i_p_exchangeblocal_provider' AND indexdef LIKE '%(expires_at)%'`;
    expect(count).toBe(1);
    expect(await sql`SELECT 1 FROM items WHERE item_network = ${SOURCE}`).toHaveLength(3);
  });

  it('refuses a network id or an id whose partition name is taken (INVALID_EXCHANGE_ID)', async () => {
    const network = await publish(page([record(randomUUID())], { sourceExchangeId: 'purple_dot' }));
    expect(network.statusCode).toBe(400);
    expect(network.json().error).toBe('INVALID_EXCHANGE_ID');
    // Same partition name as purple_dot's local partition.
    const clash = await publish(page([record(randomUUID())], { sourceExchangeId: 'purple-dot' }));
    expect(clash.statusCode).toBe(400);
    expect(clash.json().error).toBe('INVALID_EXCHANGE_ID');
    await publish(page([record(randomUUID())]));
    const twin = await publish(page([record(randomUUID())], { sourceExchangeId: 'exchangeb.local' }));
    expect(twin.json().error).toBe('INVALID_EXCHANGE_ID');
    expect(await sql`SELECT 1 FROM items WHERE item_network IN ('purple-dot', 'exchangeb.local')`).toHaveLength(0);
  });

  it('creates no partition for a page with nothing to store', async () => {
    // Every record refused (ID_IN_USE), then an empty closing page.
    const res = await publish(page([record(LOCAL_ID)], { sourceExchangeId: 'exchange-d.local' }));
    expect(res.json()).toMatchObject({ accepted: 0, rejected: [{ item_id: LOCAL_ID, reason: 'ID_IN_USE' }] });
    await publish(page([], { sourceExchangeId: 'exchange-e.local', complete: true }));
    const parts = await partitions();
    expect(parts.filter((p) => p.startsWith('i_p_exchangedlocal') || p.startsWith('i_p_exchangeelocal'))).toEqual([]);
  });

  it('refuses a copy whose item_id is a local record or another exchange\'s copy (ID_IN_USE)', async () => {
    const fresh = randomUUID(); const fromC = randomUUID();
    await publish(page([record(fromC)], { sourceExchangeId: 'exchange-c.local' }));
    // LOCAL_ID is a local purple_dot record; its domain and type do not matter.
    const res = await publish(page([record(LOCAL_ID), record(fromC), record(fresh)]));
    expect(res.json()).toMatchObject({
      accepted: 1,
      rejected: [{ item_id: LOCAL_ID, reason: 'ID_IN_USE' }, { item_id: fromC, reason: 'ID_IN_USE' }],
    });
    const held = await sql<{ item_id: string; item_network: string }[]>`
      SELECT item_id::text AS item_id, item_network FROM items WHERE item_id IN (${LOCAL_ID}, ${fromC}, ${fresh}) ORDER BY item_network`;
    expect(held.map((r) => [r.item_id, r.item_network])).toEqual([
      [fresh, SOURCE], [fromC, 'exchange-c.local'], [LOCAL_ID, 'purple_dot'],
    ]);
    expect(await queued()).toEqual([fromC, fresh]);
  });

  it('a published copy is indexed by the local worker path with its network\'s fields', async () => {
    const id = randomUUID();
    await publish(page([record(id, { service_details: 'speech therapy' })]));
    const [raw] = await events();
    const embedded: string[] = [];
    await processEvent({
      event: raw as unknown as ItemEvent, sql,
      repo: new ItemSearchRepo(sql, N),
      embedder: { embed: async (texts: string[]) => { embedded.push(...texts); return texts.map(() => Array.from({ length: N }, (_, i) => (i === 0 ? 1 : 0))); } },
      fieldsFor: (n, d, t) => registry.vectorizeFields(registry.networkOf(n), d, t),
      modelVersion: 'm',
    });
    expect(embedded.join(' ')).toContain('speech therapy');
    const [row] = await sql<{ item_network: string; has: boolean }[]>`
      SELECT item_network, embedding IS NOT NULL AS has FROM item_search WHERE item_id = ${id}`;
    expect(row).toEqual({ item_network: SOURCE, has: true });
  });

  it('does not queue an identical record again, but moves its expiry', async () => {
    const id = randomUUID();
    await publish(page([record(id)], { ttlSeconds: 600 }));
    const again = await publish(page([record(id)], { ttlSeconds: 7200 }));
    expect(again.json()).toMatchObject({ accepted: 0, unchanged: 1 });
    expect(await queued()).toEqual([id]);
    const [{ ttl }] = await sql<{ ttl: number }[]>`SELECT extract(epoch FROM expires_at - now())::int AS ttl FROM items WHERE item_id = ${id}`;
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
    expect(await sql`SELECT 1 FROM items WHERE item_network = ${SOURCE}`).toHaveLength(0);
  });

  it('with complete=true deletes the records this run did not refresh, and their index rows', async () => {
    const kept = randomUUID(); const dropped = randomUUID();
    await publish(page([record(kept), record(dropped)], { complete: true }));
    await sql`INSERT INTO item_search (item_network, item_domain, item_type, item_id, lifecycle_status)
      VALUES (${SOURCE}, ${scope.item_domain}, ${scope.item_type}, ${dropped}, 'live')`;
    // Rows of an earlier run expire before this run's start + ttl.
    await sql`UPDATE items SET expires_at = now() + interval '10 minutes' WHERE item_network = ${SOURCE}`;

    const run = randomUUID();
    await publish(page([record(kept)], { syncRunId: run }));
    const last = await publish(page([], { syncRunId: run, complete: true }));
    expect(last.json().deleted).toBe(1);
    const left = await sql<{ item_id: string }[]>`SELECT item_id::text AS item_id FROM items WHERE item_network = ${SOURCE}`;
    expect(left.map((r) => r.item_id)).toEqual([kept]);
    expect(await sql`SELECT 1 FROM item_search WHERE item_id = ${dropped}`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM items WHERE item_id = ${LOCAL_ID}`).toHaveLength(1);
  });

  it('keeps a copy as it is, until it expires, when its record fails the schema but still carries every field', async () => {
    const fits = randomUUID(); const nowInvalid = randomUUID();
    const held = { service_details: 'speech therapy', provider_category: 'NGO' };
    await publish(page([record(fits), record(nowInvalid, held)], { complete: true }));
    await sql`UPDATE items SET expires_at = now() + interval '10 minutes' WHERE item_network = ${SOURCE}`;

    // Every field is still sent, but one no longer fits (as after a target schema change).
    const run = randomUUID();
    const first = await publish(page([record(fits), record(nowInvalid, { ...held, provider_category: 'Hospital' })], { syncRunId: run }));
    expect(first.json().rejected).toEqual([{ item_id: nowInvalid, reason: 'SCHEMA_INVALID', fields: ['provider_category: not an allowed value'] }]);
    const last = await publish(page([], { syncRunId: run, complete: true }));
    expect(last.json().deleted).toBe(0);

    const [kept] = await sql<{ item_state: Record<string, unknown>; ttl: number }[]>`
      SELECT item_state, extract(epoch FROM expires_at - now())::int AS ttl FROM items WHERE item_id = ${nowInvalid}`;
    expect(kept.item_state).toEqual(held);
    expect(kept.ttl).toBeLessThanOrEqual(600);
    expect((await queued()).filter((id) => id === nowInvalid)).toHaveLength(1);
    expect(await redis.exists(schemaInvalidKey(SOURCE, run))).toBe(0);
  });

  it('removes from a rejected copy the fields and locations the source no longer sends, keeping its expiry', async () => {
    const id = randomUUID();
    await publish(page([record(id, { service_details: 'speech therapy', provider_category: 'NGO' })], { complete: true }));
    await sql`UPDATE items SET expires_at = now() + interval '10 minutes' WHERE item_id = ${id}`;
    await redis.set('search:cached-page', '{}');

    // The source stopped sharing service_details (required here) and the location.
    const run = randomUUID();
    const first = await publish(page([{ ...record(id, { provider_category: 'NGO' }), item_locations: [] }], { syncRunId: run }));
    expect(first.json().rejected).toEqual([{ item_id: id, reason: 'SCHEMA_INVALID', fields: ['service_details: required'] }]);
    const last = await publish(page([], { syncRunId: run, complete: true }));
    expect(last.json().deleted).toBe(0);

    const [copy] = await sql<{ item_state: Record<string, unknown>; item_locations: unknown[]; ttl: number }[]>`
      SELECT item_state, item_locations, extract(epoch FROM expires_at - now())::int AS ttl FROM items WHERE item_id = ${id}`;
    expect(copy.item_state).toEqual({ provider_category: 'NGO' });
    expect(copy.item_locations).toEqual([]);
    expect(copy.ttl).toBeLessThanOrEqual(600);
    expect((await queued()).filter((q) => q === id)).toHaveLength(2);
    expect(await redis.exists('search:cached-page')).toBe(0);
  });

  it('clears cached discover pages when a complete run deletes copies', async () => {
    await publish(page([record(randomUUID())], { complete: true }));
    await sql`UPDATE items SET expires_at = now() + interval '10 minutes' WHERE item_network = ${SOURCE}`;
    await redis.set('search:cached-page', '{}');

    const run = randomUUID();
    await publish(page([record(randomUUID())], { syncRunId: run }));
    const last = await publish(page([], { syncRunId: run, complete: true }));

    expect(last.json().deleted).toBe(1);
    expect(await redis.exists('search:cached-page')).toBe(0);
  });

  it('deletes nothing when the run\'s earlier pages are unknown at the closing call', async () => {
    const a = randomUUID(); const b = randomUUID();
    const run = randomUUID();
    await publish(page([record(a), record(b)], { syncRunId: run }));
    // The run's marker is lost (Redis restart or eviction) before the closing call.
    await redis.del(runStartKey(SOURCE, run));

    const last = await publish(page([], { syncRunId: run, complete: true }));

    expect(last.json().deleted).toBe(0);
    expect(await sql`SELECT 1 FROM items WHERE item_network = ${SOURCE}`).toHaveLength(2);
    expect(await redis.exists(runStartKey(SOURCE, run))).toBe(0);
  });

  it('a run with no pages deletes nothing; the copies lapse at their expiry', async () => {
    await publish(page([record(randomUUID())]));
    const res = await publish(page([], { complete: true }));
    expect(res.json().deleted).toBe(0);
    expect(await sql`SELECT 1 FROM items WHERE item_network = ${SOURCE}`).toHaveLength(1);
  });

  it('an empty opening page makes the run known: closing it deletes every copy the exchange withdrew', async () => {
    await publish(page([record(randomUUID()), record(randomUUID())]));
    const run = randomUUID();
    await publish(page([], { syncRunId: run }));
    const last = await publish(page([], { syncRunId: run, complete: true }));
    expect(last.json().deleted).toBe(2);
    expect(await sql`SELECT 1 FROM items WHERE item_network = ${SOURCE}`).toHaveLength(0);
  });

  it('keeps the records sent on the closing page itself', async () => {
    const first = randomUUID(); const onLast = randomUUID(); const withdrawn = randomUUID();
    await publish(page([record(withdrawn)]));
    const run = randomUUID();
    await publish(page([record(first)], { syncRunId: run }));
    const last = await publish(page([record(onLast)], { syncRunId: run, complete: true }));
    expect(last.json()).toMatchObject({ accepted: 1, deleted: 1 });
    const left = await sql<{ item_id: string }[]>`SELECT item_id::text AS item_id FROM items WHERE item_network = ${SOURCE} ORDER BY item_id`;
    expect(left.map((r) => r.item_id)).toEqual([first, onLast].sort());
  });

  it('deletes a record the run did not refresh after the ttl was lowered', async () => {
    const kept = randomUUID(); const withdrawn = randomUUID();
    await publish(page([record(kept), record(withdrawn)], { ttlSeconds: 2_592_000 }));

    const run = randomUUID();
    await publish(page([record(kept)], { syncRunId: run, ttlSeconds: 3600 }));
    const last = await publish(page([], { syncRunId: run, ttlSeconds: 3600, complete: true }));

    expect(last.json().deleted).toBe(1);
    const left = await sql<{ item_id: string }[]>`SELECT item_id::text AS item_id FROM items WHERE item_network = ${SOURCE}`;
    expect(left.map((r) => r.item_id)).toEqual([kept]);
  });

  it('matches an upper-case item_id to the stored one: ID_IN_USE holds, an unchanged copy is not queued again', async () => {
    const local = await publish(page([record(LOCAL_ID.toUpperCase())]));
    expect(local.json().rejected).toContainEqual({ item_id: LOCAL_ID, reason: 'ID_IN_USE' });

    const id = randomUUID();
    await publish(page([record(id)]));
    const again = await publish(page([record(id.toUpperCase())]));
    expect(again.json()).toMatchObject({ accepted: 0, unchanged: 1 });
    expect((await queued()).filter((q) => q === id)).toHaveLength(1);
  });

  it('rejects a record Signals-DPG cannot serve (INVALID_FIELDS) and stores the rest of the page', async () => {
    const good = randomUUID(); const badUrl = randomUUID(); const badPlace = randomUUID();
    const res = await publish(page([
      record(good),
      { ...record(badUrl), item_instance_url: 'javascript:alert(1)' },
      { ...record(badPlace), item_locations: [{ lat: 200, lng: 77.6 }] },
    ]));

    expect(res.json()).toMatchObject({
      accepted: 1,
      rejected: [
        { item_id: badUrl, reason: 'INVALID_FIELDS', fields: ['item_instance_url'] },
        { item_id: badPlace, reason: 'INVALID_FIELDS', fields: ['item_locations[0]'] },
      ],
    });
    const left = await sql<{ item_id: string }[]>`SELECT item_id::text AS item_id FROM items WHERE item_network = ${SOURCE}`;
    expect(left.map((r) => r.item_id)).toEqual([good]);
  });

  it('keeps a copy as it is, until it expires, when its record is now rejected as INVALID_FIELDS', async () => {
    const fits = randomUUID(); const nowBad = randomUUID();
    await publish(page([record(fits), record(nowBad)], { complete: true }));
    await sql`UPDATE items SET expires_at = now() + interval '10 minutes' WHERE item_network = ${SOURCE}`;

    const run = randomUUID();
    const first = await publish(page([record(fits), { ...record(nowBad), item_locations: [{ lat: 200, lng: 77.6 }] }], { syncRunId: run }));
    expect(first.json().rejected).toEqual([{ item_id: nowBad, reason: 'INVALID_FIELDS', fields: ['item_locations[0]'] }]);
    const last = await publish(page([], { syncRunId: run, complete: true }));
    expect(last.json().deleted).toBe(0);

    const [kept] = await sql<{ item_locations: unknown; ttl: number }[]>`
      SELECT item_locations, extract(epoch FROM expires_at - now())::int AS ttl FROM items WHERE item_id = ${nowBad}`;
    expect(kept.item_locations).not.toEqual([{ lat: 200, lng: 77.6 }]);
    expect(kept.ttl).toBeLessThanOrEqual(600);
  });

  it('keeps other exchanges\' rows on a complete run', async () => {
    const other = randomUUID();
    await publish(page([record(other)], { sourceExchangeId: 'exchange-c.local' }));
    await sql`UPDATE items SET expires_at = now() + interval '1 minute' WHERE item_network <> 'purple_dot'`;
    const res = await publish(page([], { complete: true }));
    expect(res.json().deleted).toBe(0);
    expect(await sql`SELECT 1 FROM items WHERE item_id = ${other}`).toHaveLength(1);
  });
});

describe('DELETE /v1/exchanges/:exchangeId/records', () => {
  it('drops only that exchange\'s partitions and index rows', async () => {
    const b = randomUUID(); const c = randomUUID();
    await publish(page([record(b)]));
    await publish(page([record(c)], { sourceExchangeId: 'exchange-c.local' }));
    await sql`INSERT INTO item_search (item_network, item_domain, item_type, item_id, lifecycle_status)
      VALUES (${SOURCE}, ${scope.item_domain}, ${scope.item_type}, ${b}, 'live'),
             ('purple_dot', ${scope.item_domain}, ${scope.item_type}, ${LOCAL_ID}, 'live')`;
    await redis.set('search:cached-page', '{}');

    const res = await app.inject({ method: 'DELETE', url: `/v1/exchanges/${SOURCE}/records`, headers: { authorization: `Bearer ${bearer}` } });
    expect(res.json()).toEqual({ deleted: 1 });
    const left = await sql<{ item_network: string }[]>`SELECT item_network FROM items ORDER BY item_network`;
    expect(left.map((r) => r.item_network)).toEqual(['exchange-c.local', 'purple_dot']);
    const parts = await partitions();
    expect(parts).not.toContain('i_p_exchangeblocal');
    expect(parts).not.toContain('i_p_exchangeblocal_provider');
    expect(parts).toContain('i_p_purpledot_provider');
    const index = await sql<{ item_network: string }[]>`SELECT item_network FROM item_search`;
    expect(index.map((r) => r.item_network)).toEqual(['purple_dot']);
    expect(await redis.get('search:cached-page')).toBeNull();
  });

  it('refuses a network id or this exchange\'s id, leaving local records', async () => {
    for (const id of ['purple_dot', exchange.exchangeId]) {
      const res = await app.inject({ method: 'DELETE', url: `/v1/exchanges/${id}/records`, headers: { authorization: `Bearer ${bearer}` } });
      expect(res.statusCode, id).toBe(400);
      expect(res.json().error).toBe('INVALID_EXCHANGE_ID');
    }
    expect(await sql`SELECT 1 FROM items WHERE item_id = ${LOCAL_ID}`).toHaveLength(1);
  });

  it('403 for an API key, even the Adapter user\'s', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/v1/exchanges/${SOURCE}/records`, headers: { 'x-api-key': ADAPTER_KEY } });
    expect(res.statusCode).toBe(403);
  });
});

describe('expiry', () => {
  it('deletes expired copies and their index rows, never local records', async () => {
    const live = randomUUID(); const old = randomUUID();
    await publish(page([record(live), record(old)]));
    await sql`UPDATE items SET expires_at = now() - interval '1 second' WHERE item_id = ${old}`;
    await sql`INSERT INTO item_search (item_network, item_domain, item_type, item_id, lifecycle_status)
      VALUES (${SOURCE}, ${scope.item_domain}, ${scope.item_type}, ${old}, 'live')`;
    expect(await deleteExpiredCopies(sql, registry.networkIds())).toBe(1);
    const left = await sql<{ item_id: string }[]>`SELECT item_id::text AS item_id FROM items ORDER BY item_id`;
    expect(left.map((r) => r.item_id).sort()).toEqual([live, LOCAL_ID].sort());
    expect(await sql`SELECT 1 FROM item_search WHERE item_id = ${old}`).toHaveLength(0);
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
