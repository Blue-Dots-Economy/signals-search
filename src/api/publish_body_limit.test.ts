import { describe, it, expect } from 'vitest';
import { buildServer, type ApiDeps } from './server.js';
import type { ExchangeConfig } from '../config.js';

// No DB/Redis needed: the body is read, or refused as too large, before the
// handler runs; the token check refuses the caller without touching either.
const exchange = {
  exchangeId: 'exchange-a.local',
  networkId: 'purple_dot',
  ingestStream: 'test:item-events',
  publishMaxRecords: 100,
  expiryIntervalMs: 300_000,
} as ExchangeConfig;
const deps = {
  sql: {} as ApiDeps['sql'],
  redis: {} as ApiDeps['redis'],
  embedder: { embed: async () => [] },
  registry: {} as ApiDeps['registry'],
  rerank: { model: 'r', defaultOn: false, topN: 50 },
  cacheTtlSeconds: 0,
  embeddingDim: 1024,
  defaultDistanceMeters: 30000,
  exchange,
  adapterToken: async () => false,
} as ApiDeps;

function publish(app: ReturnType<typeof buildServer>, bytes: number) {
  const payload = JSON.stringify({ pad: 'x'.repeat(bytes) });
  return app.inject({
    method: 'POST', url: '/v1/publish', payload,
    headers: { 'content-type': 'application/json', authorization: 'Bearer not-the-adapter' },
  });
}

describe('POST /v1/publish body size', () => {
  it('reads a page larger than 1 MB, as long job postings make one', async () => {
    const app = buildServer({ deps });
    const res = await publish(app, 3 * 1024 * 1024);
    expect(res.statusCode).not.toBe(413);
    await app.close();
  });

  it('refuses a page over the publish limit with 413', async () => {
    const app = buildServer({ deps });
    const res = await publish(app, 11 * 1024 * 1024);
    expect(res.statusCode).toBe(413);
    await app.close();
  });
});
