import { Redis } from 'ioredis';
import { loadConfig } from '../config.js';
import { createApiSqlClient } from '../db/client.js';
import { assertSchemaReady, assertExchangeSchemaReady } from '../db/migrate.js';
import { buildServer } from './server.js';
import { createAdapterTokenVerifier } from './adapter_token.js';
import { OpenAiCompatibleEmbedder } from '../embedding/provider.js';
import { SignalsGeocoder } from '../geo/geocoder.js';
import { ClientCredentialsTokenSource } from '../geo/token_source.js';
import { loadNetworkRegistry } from '../config/network_registry.js';

async function main() {
  const cfg = loadConfig();
  // With exchange on, copies need item_search and the expires_at column: fail
  // at start rather than on the first discover or publish.
  if (cfg.exchange) {
    await assertSchemaReady(cfg.databaseUrl);
    await assertExchangeSchemaReady(cfg.databaseUrl);
  }
  const sql = createApiSqlClient(cfg.databaseUrl);
  const redis = new Redis(cfg.redisUrl);
  const embedder = new OpenAiCompatibleEmbedder(cfg.embedding);
  const registry = await loadNetworkRegistry(cfg.networkConfigPath, { exchangeNetworkId: cfg.exchange?.networkId });
  const geocoder = cfg.geocode
    ? new SignalsGeocoder({
        baseUrl: cfg.geocode.baseUrl,
        timeoutMs: cfg.geocode.timeoutMs,
        tokens: new ClientCredentialsTokenSource({
          tokenUrl: cfg.geocode.tokenUrl,
          clientId: cfg.geocode.clientId,
          clientSecret: cfg.geocode.clientSecret,
          timeoutMs: cfg.geocode.timeoutMs,
        }),
      })
    : undefined;
  const app = buildServer({
    deps: { sql, redis, embedder, registry, rerank: cfg.rerank, cacheTtlSeconds: cfg.cache.ttlSeconds, embeddingDim: cfg.embedding.dim, defaultDistanceMeters: cfg.search.defaultDistanceMeters, geocoder, radiusByPrecision: cfg.search.radiusByPrecision, exchange: cfg.exchange, adapterToken: cfg.exchange && createAdapterTokenVerifier(cfg.exchange.adapterToken), resultOrder: cfg.discover.resultOrder },
    apiReference: cfg.apiReference,
  });
  if (!geocoder) app.log.info('text-address search disabled: geocoding is not configured');

  // Graceful shutdown: drain HTTP, then close Redis and Postgres. Guarded so a
  // second signal cannot double-close.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('api received', signal, '— shutting down');
    try {
      await app.close();
      await redis.quit().catch(() => redis.disconnect());
      await sql.end({ timeout: 5 });
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: '0.0.0.0', port: cfg.api.port });
}

main().catch((err) => { console.error('api crashed', err); process.exit(1); });
