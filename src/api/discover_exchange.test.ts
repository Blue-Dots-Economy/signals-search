import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startSearchApp, oneHot, EMBEDDING_DIM, type SearchApp } from '../../test/support/search_app.js';
import { createItemActionsTable } from '../../test/support/pg.js';
import type { ExchangeConfig } from '../config.js';
import type { FastifyInstance } from 'fastify';

const KEY = 'sk_discover_exchange_test_key_abcdefgh';
const LOCAL = 'exchange-a.local';
const OTHER = 'exchange-b.local';
const exchange: ExchangeConfig = {
  exchangeId: LOCAL, adapterUserId: 'usr_adapter', ingestStream: 's', dlqStream: 's:dlq',
  publishMaxRecords: 100, expiryIntervalMs: 300_000,
};
const scope = { item_network: 'purple_dot', item_domain: 'provider', item_type: 'profile_1.0' };

// Query vector is oneHot(0). Cosine: L1 = 1, C1 = 0.8, L2 = 0, so merged
// relevance order is L1, C1, L2 and own_first is L1, L2, C1.
const L1 = '11111111-1111-1111-1111-111111111111';
const L2 = '22222222-2222-2222-2222-222222222222';
const C1 = '33333333-3333-3333-3333-333333333333';
const EXPIRED = '44444444-4444-4444-4444-444444444444';
const SEEKER = '55555555-5555-5555-5555-555555555555';
const SEEKER_COPY = '66666666-6666-6666-6666-666666666666';
const BLR = { lat: 12.93, lng: 77.62 };
const PUNE = { lat: 18.52, lng: 73.85 };

function between(): number[] {
  const v = Array.from({ length: EMBEDDING_DIM }, () => 0);
  v[0] = 0.8; v[1] = 0.6;
  return v;
}

let h: SearchApp; let app: FastifyInstance; let ownFirst: FastifyInstance; let plain: FastifyInstance;

async function local(id: string, domain: string, vec: number[], created: string, loc: { lat: number; lng: number }) {
  await h.sql`INSERT INTO items (item_network, item_domain, item_type, item_id, item_state, item_locations, item_instance_url, item_schema_url, created_at, created_by)
    VALUES (${scope.item_network}, ${domain}, ${scope.item_type}, ${id}, ${h.sql.json({ service_details: 'speech therapy', provider_category: 'NGO' })},
      ${h.sql.json([loc])}, 'u', 's', ${created}, 'user-1')`;
  await h.repo.upsert({ ...scope, item_domain: domain, item_id: id, embedding: vec, locations: [loc], lifecycleStatus: 'live', modelVersion: 'm', contentHash: id, sourceUpdatedAtEpoch: '1700000000' });
}

async function copy(id: string, vec: number[], created: string, loc: { lat: number; lng: number }, expires = "now() + interval '1 hour'", domain = scope.item_domain) {
  await h.sql`INSERT INTO exchange_items (exchange_id, item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url, item_state, item_locations, lifecycle_status, created_at, expires_at)
    VALUES (${OTHER}, ${scope.item_network}, ${domain}, ${scope.item_type}, ${id}, 'u', 's',
      ${h.sql.json({ service_details: 'speech therapy', provider_category: 'Clinic' })}, ${h.sql.json([loc])}, 'live', ${created}, ${h.sql.unsafe(expires)})`;
  await h.sql`INSERT INTO exchange_item_search (exchange_id, item_network, item_domain, item_type, item_id, embedding, geo, lifecycle_status)
    VALUES (${OTHER}, ${scope.item_network}, ${domain}, ${scope.item_type}, ${id}, ${`[${vec.join(',')}]`}::vector,
      ST_SetSRID(ST_GeomFromText(${`MULTIPOINT(${loc.lng} ${loc.lat})`}), 4326)::geography, 'live')`;
}

function discover(target: FastifyInstance, intent: Record<string, unknown>, pagination?: Record<string, number>) {
  return target.inject({
    method: 'POST', url: '/v1/discover', headers: { 'x-api-key': KEY },
    payload: {
      context: { messageId: 'm', networkId: scope.item_network, domain: scope.item_domain, itemType: scope.item_type },
      message: { intent, ...(pagination ? { pagination } : {}) },
    },
  });
}

const ids = (res: { json: () => { message: { items: { item_id: string }[] } } }) =>
  res.json().message.items.map((i) => i.item_id);

beforeAll(async () => {
  h = await startSearchApp({ apiKey: KEY, deps: { exchange, resultOrder: 'merged' } });
  app = h.app;
  ownFirst = h.buildWith({ exchange, resultOrder: 'own_first' });
  plain = h.buildWith({});
  await createItemActionsTable(h.sql);
  await local(L1, 'provider', oneHot(0), '2026-01-01T00:00:00Z', BLR);
  await local(L2, 'provider', oneHot(1), '2026-03-01T00:00:00Z', BLR);
  await local(SEEKER, 'seeker', oneHot(0), '2026-01-01T00:00:00Z', BLR);
  await copy(C1, between(), '2026-02-01T00:00:00Z', PUNE);
  await copy(EXPIRED, oneHot(0), '2026-02-01T00:00:00Z', PUNE, "now() - interval '1 minute'");
  await copy(SEEKER_COPY, oneHot(0), '2026-02-01T00:00:00Z', PUNE, "now() + interval '1 hour'", 'seeker');
}, 300_000);
afterAll(async () => { await h?.stop(); });

describe('POST /v1/discover with copies from other exchanges', () => {
  it('merged: one ranking over local records and copies, each tagged with its exchange', async () => {
    const res = await discover(app, { textSearch: 'speech therapy' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(ids(res)).toEqual([L1, C1, L2]);
    expect(body.message.items.map((i: { exchange_id: string }) => i.exchange_id)).toEqual([LOCAL, OTHER, LOCAL]);
    expect(body.message.items[1].created_by).toBeNull();
    expect(body.message.meta).toMatchObject({ total: 3, totalLocal: 2, totalOther: 1 });
  });

  it('own_first: local results, then copies', async () => {
    expect(ids(await discover(ownFirst, { textSearch: 'speech therapy' }))).toEqual([L1, L2, C1]);
  });

  it('never returns an expired copy', async () => {
    expect(ids(await discover(app, { textSearch: 'speech therapy' }))).not.toContain(EXPIRED);
  });

  it('includeOtherExchanges: false returns local records only', async () => {
    const res = await discover(app, { textSearch: 'speech therapy', includeOtherExchanges: false });
    expect(ids(res)).toEqual([L1, L2]);
    expect(res.json().message.meta).toMatchObject({ total: 2, totalLocal: 2, totalOther: 0 });
  });

  it('applies a radius filter to copies', async () => {
    const res = await discover(app, {
      spatial: [{ op: 's_dwithin', geometry: { type: 'Point', coordinates: [PUNE.lng, PUNE.lat] }, distanceMeters: 5000 }],
    });
    expect(ids(res)).toEqual([C1]);
  });

  it('applies a map-area filter to copies', async () => {
    const res = await discover(app, { spatial: [{ op: 'bbox', minLat: 18, minLng: 73, maxLat: 19, maxLng: 74 }] });
    expect(ids(res)).toEqual([C1]);
  });

  it('applies field filters to copies', async () => {
    const res = await discover(app, { filters: [{ op: 'eq', target: 'item_state.provider_category', value: 'Clinic' }] });
    expect(ids(res)).toEqual([C1]);
  });

  it('applies date filters to copies', async () => {
    const res = await discover(app, { created_at: { gte: Date.parse('2026-01-15T00:00:00Z') / 1000, lte: Date.parse('2026-02-15T00:00:00Z') / 1000 } });
    expect(ids(res)).toEqual([C1]);
  });

  it('newest: merged by created_at', async () => {
    const res = await discover(app, { sort: 'newest' });
    expect(ids(res)).toEqual([L2, C1, L1]);
  });

  it('nearest: merged by distance from the centre', async () => {
    const res = await discover(app, { sort: 'nearest', orderingCenter: { type: 'Point', coordinates: [PUNE.lng, PUNE.lat] } });
    expect(ids(res)[0]).toBe(C1);
  });

  it('pages across the merged list', async () => {
    const p1 = await discover(app, { textSearch: 'speech therapy' }, { limit: 1, offset: 1 });
    expect(ids(p1)).toEqual([C1]);
    const p2 = await discover(app, { textSearch: 'speech therapy' }, { limit: 2, offset: 2 });
    expect(ids(p2)).toEqual([L2]);
  });

  it('accepts a copy as the anchor, under the same interaction rules', async () => {
    const res = await discover(app, { item: { id: SEEKER_COPY } });
    expect(res.statusCode).toBe(200);
    expect(ids(res)).toEqual([L1, C1, L2]);
    // provider → provider is not an allowed interaction, for copies as for local records.
    expect((await discover(app, { item: { id: C1 } })).statusCode).toBe(403);
  });

  it('treats copies as results with no action in action filters', async () => {
    const neq = await discover(app, { item: { id: SEEKER }, filters: [{ objType: 'action', op: 'neq', target: 'status', value: 'accepted' }] });
    expect(neq.statusCode).toBe(200);
    expect(ids(neq)).toContain(C1);
    const eq = await discover(app, { item: { id: SEEKER }, filters: [{ objType: 'action', op: 'eq', target: 'status', value: 'accepted' }] });
    expect(ids(eq)).not.toContain(C1);
  });

  it('without exchange: no copies and no exchange fields, as before', async () => {
    const res = await discover(plain, { textSearch: 'speech therapy' });
    const body = res.json();
    expect(ids(res)).toEqual([L1, L2]);
    expect(body.message.items[0].exchange_id).toBeUndefined();
    expect(body.message.meta.totalLocal).toBeUndefined();
  });
});
