import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { startPostgres, sqlClient, createItemActionsTable } from '../../test/support/pg.js';
import { runMigrations } from '../db/migrate.js';
import { ItemSearchRepo } from '../db/item_search_repo.js';
import { loadNetworkRegistry } from '../config/network_registry.js';
import { buildServer } from './server.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Sql } from 'postgres';
import type { FastifyInstance } from 'fastify';

let pg: StartedPostgreSqlContainer; let sql: Sql; let app: FastifyInstance;
const N = 1024;
const RAW = 'sk_signals_flat_test_key_abcdefghijklmnop';
const base = { item_network: 'purple_dot', item_domain: 'provider', item_type: 'profile_1.0', sourceUpdatedAtEpoch: '1700000000' };
const seekerBase = { item_network: 'purple_dot', item_domain: 'seeker', item_type: 'profile_1.0', sourceUpdatedAtEpoch: '1700000000' };
const A = '11111111-1111-1111-1111-111111111111';
const S1 = '33333333-3333-3333-3333-333333333333'; // seeker anchor co-located with A
const fakeEmbedder = { embed: async (t: string[]) => t.map(() => { const v = Array.from({ length: N }, () => 0); v[0] = 1; return v; }) };
const noRedis = { get: async () => null, set: async () => 'OK' } as any;

beforeAll(async () => {
  pg = await startPostgres(); const url = pg.getConnectionUri(); await runMigrations(url); sql = sqlClient(url);
  await sql`CREATE TABLE items (item_network text,item_domain text,item_type text,item_id uuid,item_state jsonb NOT NULL DEFAULT '{}',item_locations jsonb NOT NULL DEFAULT '[]',lifecycle_status text NOT NULL DEFAULT 'live',verification_status text NOT NULL DEFAULT 'pending',verified_fields text[] NOT NULL DEFAULT '{}',item_instance_url text,item_schema_url text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),created_by text,PRIMARY KEY (item_network,item_domain,item_type,item_id))`;
  await sql`INSERT INTO items (item_network,item_domain,item_type,item_id,item_state,item_locations) VALUES (${base.item_network},${base.item_domain},${base.item_type},${A},'{"provider_category":"NGO / Trust","service_details":"speech therapy","trade":"plumber","pincode":"560001"}','[{"lat":12.93,"lng":77.62}]')`;
  await sql`INSERT INTO items (item_network,item_domain,item_type,item_id,item_state,item_locations) VALUES
    (${seekerBase.item_network},${seekerBase.item_domain},${seekerBase.item_type},${S1},'{"needs":"speech therapy"}','[{"lat":12.93,"lng":77.62}]')`;
  await createItemActionsTable(sql);
  await sql`CREATE TABLE "apikey" (id text PRIMARY KEY, key text NOT NULL, reference_id text, user_id text, enabled boolean NOT NULL DEFAULT true, expires_at timestamp, remaining integer)`;
  await sql`INSERT INTO "apikey" (id,key,user_id,enabled) VALUES ('k1', ${createHash('sha256').update(RAW).digest('base64url')}, 'usr_1', true)`;
  const repo = new ItemSearchRepo(sql, N);
  const v = Array.from({ length: N }, () => 0); v[0] = 1;
  await repo.upsert({ ...base, item_id: A, embedding: v, locations: [{ lat: 12.93, lng: 77.62 }], lifecycleStatus: 'live', modelVersion: 'm', contentHash: 'a' });
  await repo.upsert({ ...seekerBase, item_id: S1, embedding: v, locations: [{ lat: 12.93, lng: 77.62 }], lifecycleStatus: 'live', modelVersion: 'm', contentHash: 's1' });
  const registry = await loadNetworkRegistry('test/fixtures/networks');
  app = buildServer({ deps: { sql, redis: noRedis, embedder: fakeEmbedder, registry, rerank: { model: 'r', defaultOn: false, topN: 50 }, cacheTtlSeconds: 0, embeddingDim: N, defaultDistanceMeters: 30000 } });
});
afterAll(async () => { await app?.close(); await sql?.end(); await pg?.stop(); });

const ctx = { networkId: 'purple_dot', domain: 'provider', itemType: 'profile_1.0' };
const post = (url: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { 'x-api-key': RAW }, payload: payload as object });

describe('POST /v1/search/flat', () => {
  it('401 without an api key', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/search/flat', payload: { 'context.messageId': 'm1' } });
    expect(res.statusCode).toBe(401);
  });

  it('free-text: identical result to the equivalent nested /v1/search call', async () => {
    const nested = await post('/v1/search', {
      context: { messageId: 'm1', ...ctx },
      message: { intent: { textSearch: 'speech therapy' } },
    });
    const flat = await post('/v1/search/flat', {
      'context.messageId': 'm1',
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.textSearch': 'speech therapy',
    });
    expect(nested.statusCode).toBe(200);
    expect(flat.statusCode).toBe(200);
    expect(flat.json()).toEqual(nested.json());
    expect(flat.json().message.items[0].item_id).toBe(A);
  });

  it('anchor: item.id via flat key resolves the anchor', async () => {
    const flat = await post('/v1/search/flat', {
      'context.messageId': 'm2',
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.item.id': S1,
    });
    expect(flat.statusCode).toBe(200);
    expect(flat.json().message.items.map((i: { item_id: string }) => i.item_id)).toContain(A);
  });

  it('geo: indexed coordinate + distance keys parity with nested spatial clause', async () => {
    const spatial = { op: 's_dwithin' as const, geometry: { type: 'Point' as const, coordinates: [77.62, 12.93] as [number, number] }, distanceMeters: 5000 };
    const nested = await post('/v1/search', {
      context: { messageId: 'm3', ...ctx },
      message: { intent: { textSearch: 'speech therapy', spatial: [spatial] } },
    });
    const flat = await post('/v1/search/flat', {
      'context.messageId': 'm3',
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.textSearch': 'speech therapy',
      'message.intent.spatial.0.op': 's_dwithin',
      'message.intent.spatial.0.geometry.type': 'Point',
      'message.intent.spatial.0.geometry.coordinates.0': '77.62',
      'message.intent.spatial.0.geometry.coordinates.1': '12.93',
      'message.intent.spatial.0.distanceMeters': '5000',
    });
    expect(flat.statusCode).toBe(200);
    expect(flat.json()).toEqual(nested.json());
    expect(flat.json().message.items[0].item_id).toBe(A);
    expect(flat.json().message.items[0].distanceMeters).toBeLessThan(5000);
  });

  it('filters: indexed filter clause parity with nested filters array', async () => {
    const nested = await post('/v1/search', {
      context: { messageId: 'm4', ...ctx },
      message: { intent: { textSearch: 'speech therapy', filters: [{ op: 'eq', target: 'item_state.trade', value: 'plumber' }] } },
    });
    const flat = await post('/v1/search/flat', {
      'context.messageId': 'm4',
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.textSearch': 'speech therapy',
      'message.intent.filters.0.op': 'eq',
      'message.intent.filters.0.target': 'item_state.trade',
      'message.intent.filters.0.value': 'plumber',
    });
    expect(flat.statusCode).toBe(200);
    expect(flat.json()).toEqual(nested.json());
    expect(flat.json().message.items[0].item_id).toBe(A);
  });

  it('numeric-string filter value matches a string-typed field (pincode) — parity with nested', async () => {
    // The flat route JSON-parses "560001" to the number 560001, while a nested
    // caller sends the string "560001". Both must match the string-stored
    // item_state.pincode, because the query builder compares (item_state->>key)
    // (text) against String(value). Proves finding #2's silent-empty premise
    // does not hold for this codebase.
    const nested = await post('/v1/search', {
      context: { messageId: 'pin', ...ctx },
      message: { intent: { textSearch: 'speech therapy', filters: [{ op: 'eq', target: 'item_state.pincode', value: '560001' }] } },
    });
    const flat = await post('/v1/search/flat', {
      'context.messageId': 'pin',
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.textSearch': 'speech therapy',
      'message.intent.filters.0.op': 'eq',
      'message.intent.filters.0.target': 'item_state.pincode',
      'message.intent.filters.0.value': '560001',
    });
    expect(nested.statusCode).toBe(200);
    expect(flat.statusCode).toBe(200);
    expect(flat.json().message.meta.total).toBe(1);
    expect(flat.json().message.items[0].item_id).toBe(A);
    expect(flat.json()).toEqual(nested.json());
  });

  it('400 (not a hang) on an over-large array index (DoS guard)', async () => {
    const res = await post('/v1/search/flat', {
      'context.messageId': 'dos',
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.textSearch': 'speech therapy',
      'message.intent.filters.1000000000.op': 'eq',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('VALIDATION_ERROR');
  });

  it('400 (not 500) on conflicting scalar and nested keys', async () => {
    const res = await post('/v1/search/flat', {
      'context.messageId': 'conflict',
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.textSearch': 'speech therapy',
      // textSearch is both a scalar (above) and given a child here → unflatten throws.
      'message.intent.textSearch.x': 'boom',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('VALIDATION_ERROR');
  });

  it('ignores prototype-pollution keys without mutating Object.prototype', async () => {
    const res = await post('/v1/search/flat', {
      'context.messageId': 'm-sec',
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.textSearch': 'speech therapy',
      '__proto__.polluted': 'yes',
      'constructor.prototype.polluted2': 'yes2',
    });
    expect(res.statusCode).toBe(200); // dangerous keys dropped, valid request proceeds
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted2).toBeUndefined();
  });

  it('400 when a required field (context.messageId) is missing', async () => {
    const res = await post('/v1/search/flat', {
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.textSearch': 'speech therapy',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('VALIDATION_ERROR');
  });

  it('400 when a leaf unflattens to the wrong type (limit is non-numeric)', async () => {
    const res = await post('/v1/search/flat', {
      'context.messageId': 'm5',
      'context.networkId': ctx.networkId,
      'context.domain': ctx.domain,
      'context.itemType': ctx.itemType,
      'message.intent.textSearch': 'speech therapy',
      'message.pagination.limit': 'abc',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('VALIDATION_ERROR');
  });
});

describe('POST /v1/search/flat — action filters, include_action and date ranges', () => {
  const flatCtx = {
    'context.messageId': 'm-flags',
    'context.networkId': ctx.networkId,
    'context.domain': ctx.domain,
    'context.itemType': ctx.itemType,
  };
  const ids = (res: { json: () => { message: { items: { item_id: string }[] } } }) => res.json().message.items.map((i) => i.item_id);

  it('applies an action clause sent as flat keys, including a list value', async () => {
    await sql`DELETE FROM item_actions`;
    await sql`INSERT INTO item_actions (partition_network,action_type,action_status,source_item_id,target_item_id)
      VALUES (${ctx.networkId},'apply','submitted',${S1},${A})`;
    const res = await post('/v1/search/flat', {
      ...flatCtx,
      'message.intent.item.id': S1,
      'message.intent.filters.0.objType': 'action',
      'message.intent.filters.0.op': 'not_in',
      'message.intent.filters.0.target': 'status_group',
      'message.intent.filters.0.value.0': 'create',
      'message.intent.filters.0.value.1': 'reject',
    });
    expect(res.statusCode).toBe(200);
    expect(ids(res)).not.toContain(A);
  });

  it('treats action values that look like JSON as strings, like the nested route', async () => {
    await sql`DELETE FROM item_actions`;
    await sql`INSERT INTO item_actions (partition_network,action_type,action_status,source_item_id,target_item_id)
      VALUES (${ctx.networkId},'apply','1',${S1},${A})`;
    const res = await post('/v1/search/flat', {
      ...flatCtx,
      'message.intent.item.id': S1,
      'message.intent.filters.0.objType': 'action',
      'message.intent.filters.0.op': 'in',
      'message.intent.filters.0.target': 'status',
      'message.intent.filters.0.value.0': '1',
      'message.intent.filters.0.value.1': 'true',
    });
    expect(res.statusCode).toBe(200);
    expect(ids(res)).toEqual([A]);
  });

  it('400 when an action value is sent as "null"', async () => {
    const res = await post('/v1/search/flat', {
      ...flatCtx,
      'message.intent.item.id': S1,
      'message.intent.filters.0.objType': 'action',
      'message.intent.filters.0.op': 'eq',
      'message.intent.filters.0.target': 'status',
      'message.intent.filters.0.value': 'null',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain('requires a string value');
  });

  it('accepts an action date bound sent as a string', async () => {
    const res = await post('/v1/search/flat', {
      ...flatCtx,
      'message.intent.item.id': S1,
      'message.intent.filters.0.objType': 'action',
      'message.intent.filters.0.op': 'gte',
      'message.intent.filters.0.target': 'created_at',
      'message.intent.filters.0.value': '1577836800',
    });
    expect(res.statusCode).toBe(200);
  });

  it('accepts include_action sent as the string "true"', async () => {
    const res = await post('/v1/search/flat', { ...flatCtx, 'message.intent.item.id': S1, 'message.intent.include_action': 'true' });
    expect(res.statusCode).toBe(200);
  });

  it('400 when include_action is sent without an anchor', async () => {
    const res = await post('/v1/search/flat', { ...flatCtx, 'message.intent.textSearch': 'speech therapy', 'message.intent.include_action': 'true' });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain('include_action requires intent.item.id');
  });

  it('accepts epoch-second date bounds sent as flat string keys', async () => {
    const res = await post('/v1/search/flat', {
      ...flatCtx,
      'message.intent.item.id': S1,
      'message.intent.created_at.gte': '1577836800',
      'message.intent.updated_at.lte': '4070908800',
    });
    expect(res.statusCode).toBe(200);
    expect(ids(res)).toContain(A);
  });
});
