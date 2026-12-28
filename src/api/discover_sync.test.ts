import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startSearchApp, type SearchApp } from '../../test/support/search_app.js';
import type { ExchangeConfig } from '../config.js';
import type { FastifyInstance } from 'fastify';
import { adapterTokens, adapterTokenConfig } from '../../test/support/adapter_token.js';

const KEY = 'sk_discover_sync_test_key_abcdefghijkl';
const exchange: ExchangeConfig = {
  exchangeId: 'exchange-a.local', adapterToken: adapterTokenConfig, networkId: 'purple_dot', ingestStream: 's',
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

let h: SearchApp; let noExchange: FastifyInstance; let tokens: Awaited<ReturnType<typeof adapterTokens>>; let bearer: string;

async function item(id: string, domain: string, owner: string | null, state: Record<string, string>, lifecycle = 'live') {
  // Every location carries a label, which the sync must never send (R1.6).
  await h.sql`INSERT INTO items (item_network, item_domain, item_type, item_id, item_state, item_locations, item_instance_url, item_schema_url, created_by, lifecycle_status)
    VALUES (${NET}, ${domain}, 'profile_1.0', ${id}, ${h.sql.json(state)}, ${h.sql.json([{ lat: 12.9, lng: 77.6, label: 'Koramangala' }])}, ${`https://a/items/${id}`}, 'https://schema/p', ${owner}, ${lifecycle})`;
}

// The Adapter asks for a sync with message.sync: true; the intent is ignored.
function sync(target: FastifyInstance, domain: string, pagination = { limit: 20, offset: 0 }, url = '/v2/discover', asSync = true, headers: Record<string, string> = { authorization: `Bearer ${bearer}` }) {
  return target.inject({
    method: 'POST', url, headers,
    payload: {
      context: { messageId: 'm', networkId: NET, domain, itemType: 'profile_1.0' },
      message: { intent: { textSearch: 'ignored' }, pagination, ...(asSync ? { sync: true } : {}) },
    },
  });
}

const ids = (res: { json: () => { message: { items: { item_id: string }[] } } }) =>
  res.json().message.items.map((i) => i.item_id);

beforeAll(async () => {
  tokens = await adapterTokens();
  bearer = await tokens.sign();
  h = await startSearchApp({ apiKey: KEY, deps: { exchange, adapterToken: tokens.verifier } });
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
  // A copy from another exchange in the same domain, owned by an adult: never synced.
  await h.sql`ALTER TABLE items ADD COLUMN expires_at timestamptz`;
  await h.sql`INSERT INTO items (item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url, created_by, lifecycle_status, expires_at)
    VALUES ('exchange-b.local', 'seeker', 'profile_1.0', ${COPY}, 'u', 's', 'adult', 'live', now() + interval '1 hour')`;
}, 300_000);
afterAll(async () => { await h?.stop(); });

describe('POST /v2/discover with the Exchange Adapter\'s token (sync)', () => {
  it('shares live seeker profiles only for owners known to be over 18, never copies', async () => {
    const res = await sync(h.app, 'seeker');
    expect(res.statusCode).toBe(200);
    expect(ids(res)).toEqual([ADULT_A, ADULT_B]);
    expect(res.json().message.meta).toEqual({ total: 2, limit: 20, offset: 0 });
  });

  it('sends coordinates without location labels (R1.6)', async () => {
    const items = (await sync(h.app, 'seeker')).json().message.items as { item_locations: unknown }[];
    expect(items.length).toBeGreaterThan(0);
    for (const i of items) expect(i.item_locations).toEqual([{ lat: 12.9, lng: 77.6 }]);
  });

  it('returns public fields, no owner, no exchange fields', async () => {
    const [first] = (await sync(h.app, 'seeker')).json().message.items;
    expect(first.item_state).toEqual({ needs: 'job' });
    expect(first.created_by).toBeUndefined();
    expect(first.exchange_id).toBeUndefined();
    expect(first.item_network).toBe('purple_dot');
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

  it('ignores exchangeScope: the Adapter always gets the sync of this exchange\'s own records', async () => {
    const res = await h.app.inject({
      method: 'POST', url: '/v2/discover', headers: { authorization: `Bearer ${bearer}` },
      payload: {
        context: { messageId: 'm', networkId: NET, domain: 'seeker', itemType: 'profile_1.0' },
        message: { intent: { exchangeScope: 'other' }, pagination: { limit: 20, offset: 0 }, sync: true },
      },
    });
    expect(ids(res)).toEqual(ids(await sync(h.app, 'seeker')));
    expect(ids(res)).not.toContain(COPY);
  });

  it('serves the sync at /v2/discover/flat too', async () => {
    const res = await h.app.inject({
      method: 'POST', url: '/v2/discover/flat', headers: { authorization: `Bearer ${bearer}` },
      payload: { 'context.messageId': 'm', 'context.networkId': NET, 'context.domain': 'seeker', 'context.itemType': 'profile_1.0',
        'message.intent.textSearch': 'ignored', 'message.sync': true },
    });
    expect(ids(res)).toEqual([ADULT_A, ADULT_B]);
  });

  it('refuses a sync of a network other than the exchange network, though it is served here', async () => {
    const otherExchange = h.buildWith({ exchange: { ...exchange, networkId: 'other_dot' }, adapterToken: tokens.verifier });
    const res = await sync(otherExchange, 'seeker');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('UNSERVED_DOMAIN');
  });

  it('refuses a sync asked for with an x-api-key, never answering with a search', async () => {
    const res = await sync(h.app, 'seeker', { limit: 20, offset: 0 }, '/v2/discover', true, { 'x-api-key': KEY });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('SYNC_NOT_ALLOWED');
  });

  it('gives an x-api-key no Adapter rights: it searches like any caller', async () => {
    const res = await sync(h.app, 'seeker', { limit: 20, offset: 0 }, '/v2/discover', false, { 'x-api-key': KEY });
    expect(res.statusCode).toBe(200);
    expect(res.json().message.meta.sort_applied).toBeDefined();
  });

  it('refuses a missing, malformed, wrong-client, expired or wrongly signed token with 401', async () => {
    const bad = [
      'Bearer ',
      'Bearer not-a-jwt',
      `Bearer ${await tokens.sign({ azp: 'aggregator-dpg' })}`,
      `Bearer ${await tokens.sign({ azp: 'exchange-adapter' }, { expiresAt: Math.floor(Date.now() / 1000) - 60 })}`,
      `Bearer ${await tokens.sign({ azp: 'exchange-adapter' }, { signWith: 'stranger' })}`,
    ];
    for (const authorization of bad) {
      for (const url of ['/v2/discover', '/v2/discover/flat']) {
        const res = await sync(h.app, 'seeker', { limit: 20, offset: 0 }, url, true, { authorization });
        expect(res.statusCode, authorization).toBe(401);
        expect(res.json().error).toBe('UNAUTHORIZED');
      }
    }
    const none = await sync(h.app, 'seeker', { limit: 20, offset: 0 }, '/v2/discover', true, {});
    expect(none.statusCode).toBe(401);
  });

  it('refuses a valid token with exchange off, never answering with a search', async () => {
    const res = await sync(noExchange, 'seeker');
    expect(res.statusCode).toBe(401);
  });

  it('refuses the Adapter\'s token without message.sync', async () => {
    const res = await sync(h.app, 'seeker', { limit: 20, offset: 0 }, '/v2/discover', false);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('ADAPTER_SYNC_ONLY');
  });

  it('/v1/search never syncs and takes only x-api-key', async () => {
    const res = await sync(h.app, 'seeker', { limit: 20, offset: 0 }, '/v1/search', true, { 'x-api-key': KEY });
    expect(res.statusCode).toBe(200);
    expect(res.json().message.meta.sort_applied).toBeDefined();
  });
});
