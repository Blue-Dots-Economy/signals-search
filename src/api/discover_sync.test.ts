import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startSearchApp, type SearchApp } from '../../test/support/search_app.js';
import type { ExchangeConfig } from '../config.js';
import type { FastifyInstance } from 'fastify';

const KEY = 'sk_discover_sync_test_key_abcdefghijkl';
// startSearchApp's key belongs to usr_1, which these tests make the Adapter.
const exchange: ExchangeConfig = {
  exchangeId: 'exchange-a.local', adapterUserId: 'usr_1', ingestStream: 's', dlqStream: 's:dlq',
  publishMaxRecords: 100, expiryIntervalMs: 300_000,
};
const NET = 'purple_dot';
const ADULT_A = '10000000-0000-0000-0000-00000000000a';
const ADULT_B = '10000000-0000-0000-0000-00000000000b';
const AGED_18 = '20000000-0000-0000-0000-000000000000';
const NO_AGE = '30000000-0000-0000-0000-000000000000';
const NO_OWNER = '40000000-0000-0000-0000-000000000000';
const DRAFT = '50000000-0000-0000-0000-000000000000';
const PROVIDER = '60000000-0000-0000-0000-000000000000';
const COPY = '70000000-0000-0000-0000-000000000000';

let h: SearchApp; let notAdapter: FastifyInstance; let noExchange: FastifyInstance;

async function item(id: string, domain: string, owner: string | null, state: Record<string, string>, lifecycle = 'live') {
  await h.sql`INSERT INTO items (item_network, item_domain, item_type, item_id, item_state, item_locations, item_instance_url, item_schema_url, created_by, lifecycle_status)
    VALUES (${NET}, ${domain}, 'profile_1.0', ${id}, ${h.sql.json(state)}, ${h.sql.json([{ lat: 12.9, lng: 77.6 }])}, ${`https://a/items/${id}`}, 'https://schema/p', ${owner}, ${lifecycle})`;
}

function sync(target: FastifyInstance, domain: string, pagination = { limit: 20, offset: 0 }) {
  return target.inject({
    method: 'POST', url: '/v1/discover', headers: { 'x-api-key': KEY },
    payload: {
      context: { messageId: 'm', networkId: NET, domain, itemType: 'profile_1.0' },
      message: { intent: { textSearch: 'ignored' }, pagination, scope: { purpose: 'sync' } },
    },
  });
}

const ids = (res: { json: () => { message: { items: { item_id: string }[] } } }) =>
  res.json().message.items.map((i) => i.item_id);

beforeAll(async () => {
  h = await startSearchApp({ apiKey: KEY, deps: { exchange } });
  notAdapter = h.buildWith({ exchange: { ...exchange, adapterUserId: 'usr_adapter' } });
  noExchange = h.buildWith({});
  await h.sql`CREATE TABLE "user" (id text PRIMARY KEY, age integer)`;
  await h.sql`INSERT INTO "user" (id, age) VALUES ('adult', 30), ('eighteen', 18), ('unknown', NULL)`;
  await item(ADULT_B, 'seeker', 'adult', { needs: 'job' });
  await item(ADULT_A, 'seeker', 'adult', { needs: 'job' });
  await item(AGED_18, 'seeker', 'eighteen', { needs: 'job' });
  await item(NO_AGE, 'seeker', 'unknown', { needs: 'job' });
  await item(NO_OWNER, 'seeker', null, { needs: 'job' });
  await item(DRAFT, 'seeker', 'adult', { needs: 'job' }, 'draft');
  await item(PROVIDER, 'provider', 'unknown', { service_details: 'speech therapy', contact_phone: '987***', full_name: 'X' });
  await h.sql`INSERT INTO exchange_items (exchange_id, item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url, lifecycle_status, expires_at)
    VALUES ('exchange-b.local', ${NET}, 'seeker', 'profile_1.0', ${COPY}, 'u', 's', 'live', now() + interval '1 hour')`;
}, 300_000);
afterAll(async () => { await h?.stop(); });

describe('POST /v1/discover, scope.purpose sync', () => {
  it('shares live seeker profiles only for owners known to be over 18, never copies', async () => {
    const res = await sync(h.app, 'seeker');
    expect(res.statusCode).toBe(200);
    expect(ids(res)).toEqual([ADULT_A, ADULT_B]);
    expect(res.json().message.meta).toEqual({ total: 2, limit: 20, offset: 0 });
  });

  it('returns public fields, no owner, tagged with this exchange', async () => {
    const [first] = (await sync(h.app, 'seeker')).json().message.items;
    expect(first.item_state).toEqual({ needs: 'job' });
    expect(first.created_by).toBeUndefined();
    expect(first.exchange_id).toBe('exchange-a.local');
    expect(first.item_instance_url).toBe(`https://a/items/${ADULT_A}`);
  });

  it('shares a provider record without age, dropping private and identity fields', async () => {
    const res = await sync(h.app, 'provider');
    expect(ids(res)).toEqual([PROVIDER]);
    expect(res.json().message.items[0].item_state).toEqual({ service_details: 'speech therapy' });
  });

  it('pages in a stable item_id order', async () => {
    expect(ids(await sync(h.app, 'seeker', { limit: 1, offset: 0 }))).toEqual([ADULT_A]);
    expect(ids(await sync(h.app, 'seeker', { limit: 1, offset: 1 }))).toEqual([ADULT_B]);
  });

  it('403 FORBIDDEN_CALLER for a key other than the Adapter\'s', async () => {
    const res = await sync(notAdapter, 'seeker');
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('FORBIDDEN_CALLER');
  });

  it('404 EXCHANGE_NOT_ENABLED when exchange is off', async () => {
    const res = await sync(noExchange, 'seeker');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('EXCHANGE_NOT_ENABLED');
  });
});
