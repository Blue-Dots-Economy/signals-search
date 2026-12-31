import { describe, it, expect } from 'vitest';
import { loadConfig } from './config.js';

describe('loadConfig', () => {
  const base = {
    DATABASE_URL: 'postgres://u:p@h:5432/db',
    REDIS_URL: 'redis://h:6379',
    EMBEDDING_BASE_URL: 'http://tei:8080/v1',
    EMBEDDING_MODEL: 'BAAI/bge-m3',
    EMBEDDING_DIM: '1024',
    NETWORK_CONFIG_PATH: './test/fixtures/networks',
  };

  it('parses a valid environment with defaults', () => {
    const cfg = loadConfig(base);
    expect(cfg.databaseUrl).toBe(base.DATABASE_URL);
    expect(cfg.embedding.dim).toBe(1024);
    expect(cfg.ingest.stream).toBe('signals:item-events');
    expect(cfg.ingest.consumerGroup).toBe('signals-search');
  });

  it('rejects an embedding dimension above the HNSW limit', () => {
    expect(() => loadConfig({ ...base, EMBEDDING_DIM: '3000' })).toThrow(/2000/);
  });

  it('throws when a required var is missing', () => {
    const { DATABASE_URL, ...rest } = base;
    expect(() => loadConfig(rest as Record<string, string>)).toThrow(/DATABASE_URL/);
  });

  it('defaults boolean flags to false when unset', () => {
    const cfg = loadConfig(base);
    expect(cfg.runMigrations).toBe(false);
    expect(cfg.rerank.defaultOn).toBe(false);
  });

  // Regression: z.coerce.boolean() read the string "false" as true, so
  // RUN_MIGRATIONS="false" wrongly ran migrations in prod.
  it('parses "false"/"0" as false and "true"/"1" as true', () => {
    expect(loadConfig({ ...base, RUN_MIGRATIONS: 'false' }).runMigrations).toBe(false);
    expect(loadConfig({ ...base, RUN_MIGRATIONS: '0' }).runMigrations).toBe(false);
    expect(loadConfig({ ...base, RUN_MIGRATIONS: 'true' }).runMigrations).toBe(true);
    expect(loadConfig({ ...base, RUN_MIGRATIONS: '1' }).runMigrations).toBe(true);
    expect(loadConfig({ ...base, RERANK_DEFAULT: 'false' }).rerank.defaultOn).toBe(false);
    expect(loadConfig({ ...base, RERANK_DEFAULT: 'true' }).rerank.defaultOn).toBe(true);
  });

  it('rejects a non-boolean flag value', () => {
    expect(() => loadConfig({ ...base, RUN_MIGRATIONS: 'maybe' })).toThrow();
  });

  it('enables the served docs surface by default (non-production, nothing set)', () => {
    const cfg = loadConfig(base);
    expect(cfg.apiReference.enabled).toBe(true);
  });

  it('disables the served docs surface in production by default', () => {
    const cfg = loadConfig({ ...base, NODE_ENV: 'production' });
    expect(cfg.apiReference.enabled).toBe(false);
  });

  it('re-enables the served docs surface in production when force-flagged', () => {
    const cfg = loadConfig({ ...base, NODE_ENV: 'production', API_REFERENCE_FORCE: 'true' });
    expect(cfg.apiReference.enabled).toBe(true);
  });

  it('disables the served docs surface outside production when explicitly turned off', () => {
    const cfg = loadConfig({ ...base, API_REFERENCE_ENABLED: 'false' });
    expect(cfg.apiReference.enabled).toBe(false);
  });

  it('passes through the public base URL when configured, and leaves it undefined otherwise', () => {
    expect(loadConfig(base).apiReference.publicBaseUrl).toBeUndefined();
    expect(
      loadConfig({ ...base, PUBLIC_API_BASE_URL: 'https://search.example.org' }).apiReference.publicBaseUrl,
    ).toBe('https://search.example.org');
  });

  describe('geocode', () => {
    const geo = {
      SIGNALS_GEOCODE_URL: 'http://signals:3000',
      KEYCLOAK_TOKEN_URL: 'http://kc/realms/r/protocol/openid-connect/token',
      KEYCLOAK_CLIENT_ID: 'search',
      KEYCLOAK_CLIENT_SECRET: 's3cret',
    };

    it('leaves geocode undefined when none of the vars are set', () => {
      expect(loadConfig(base).geocode).toBeUndefined();
    });

    it('populates geocode when all four vars are set', () => {
      expect(loadConfig({ ...base, ...geo }).geocode).toEqual({
        baseUrl: geo.SIGNALS_GEOCODE_URL,
        tokenUrl: geo.KEYCLOAK_TOKEN_URL,
        clientId: 'search',
        clientSecret: 's3cret',
        timeoutMs: 2000,
      });
    });

    it('throws naming the missing vars when only some are set', () => {
      expect(() => loadConfig({ ...base, SIGNALS_GEOCODE_URL: geo.SIGNALS_GEOCODE_URL })).toThrow(
        /KEYCLOAK_TOKEN_URL.*KEYCLOAK_CLIENT_ID.*KEYCLOAK_CLIENT_SECRET/,
      );
    });

    it('defaults and overrides the per-precision radii', () => {
      expect(loadConfig(base).search.radiusByPrecision).toEqual({
        postal_code: 10000,
        locality: 10000,
        city: 25000,
        district: 50000,
      });
      expect(
        loadConfig({ ...base, SEARCH_RADIUS_CITY_METERS: '30000' }).search.radiusByPrecision.city,
      ).toBe(30000);
    });
  });

  it('leaves exchange off by default, with merged result order', () => {
    const cfg = loadConfig(base);
    expect(cfg.exchange).toBeUndefined();
    expect(cfg.discover.resultOrder).toBe('merged');
  });

  const kc = { KEYCLOAK_ISSUER_URL: 'https://kc.example/realms/r', KEYCLOAK_JWKS_URL: 'http://keycloak:8080/realms/r/protocol/openid-connect/certs' };

  it('overrides the Adapter client id', () => {
    const cfg = loadConfig({ ...base, EXCHANGE_ENABLED: 'true', EXCHANGE_ID: 'exchange-a.local', ...kc, EXCHANGE_ADAPTER_CLIENT_ID: 'adapter-2' });
    expect(cfg.exchange?.adapterToken.clientId).toBe('adapter-2');
  });

  it('enables exchange with its ids and defaults', () => {
    const cfg = loadConfig({
      ...base, EXCHANGE_ENABLED: 'true', EXCHANGE_ID: 'exchange-a.local', ...kc,
    });
    expect(cfg.exchange).toEqual({
      exchangeId: 'exchange-a.local',
      adapterToken: { issuer: kc.KEYCLOAK_ISSUER_URL, jwksUrl: kc.KEYCLOAK_JWKS_URL, clientId: 'exchange-adapter' },
      networkId: 'blue_dot',
      ingestStream: 'signals:item-events',
      publishMaxRecords: 100,
      expiryIntervalMs: 300_000,
    });
  });

  it('reads the exchange network from EXCHANGE_NETWORK_ID', () => {
    const cfg = loadConfig({
      ...base, EXCHANGE_ENABLED: 'true', EXCHANGE_ID: 'exchange-a.local', ...kc,
      EXCHANGE_NETWORK_ID: 'purple_dot',
    });
    expect(cfg.exchange?.networkId).toBe('purple_dot');
  });

  it('fails when exchange is enabled without its ids', () => {
    expect(() => loadConfig({ ...base, EXCHANGE_ENABLED: 'true' }))
      .toThrow(/EXCHANGE_ID, KEYCLOAK_ISSUER_URL, KEYCLOAK_JWKS_URL/);
    expect(() => loadConfig({ ...base, EXCHANGE_ENABLED: 'true', EXCHANGE_ID: 'exchange-a.local', KEYCLOAK_ISSUER_URL: kc.KEYCLOAK_ISSUER_URL }))
      .toThrow(/KEYCLOAK_JWKS_URL/);
  });

  it('accepts own_first and rejects an unknown result order', () => {
    expect(loadConfig({ ...base, DISCOVER_RESULT_ORDER: 'own_first' }).discover.resultOrder).toBe('own_first');
    expect(() => loadConfig({ ...base, DISCOVER_RESULT_ORDER: 'random' })).toThrow();
  });
});
