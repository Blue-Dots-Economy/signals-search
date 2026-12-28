import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  jsonSchemaTransform,
  hasZodFastifySchemaValidationErrors,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import fastifySwagger from '@fastify/swagger';
import scalarApiReference from '@scalar/fastify-api-reference';
import { createRequire } from 'node:module';
import { z } from 'zod';
import type { Sql } from 'postgres';
import type { Redis } from 'ioredis';
import type { Embedder } from '../embedding/provider.js';
import type { Geocoder } from '../geo/geocoder.js';
import type { PlacePrecision } from './schemas.js';
import type { NetworkRegistry } from '../config/network_registry.js';
import { registerSearchRoute } from './search_route.js';
import { registerRelevanceRoute } from './relevance_route.js';
import { registerExchangeRoutes } from './exchange_routes.js';
import type { ExchangeConfig } from '../config.js';
import type { AdapterTokenVerifier } from './adapter_token.js';

/** Runs a dependency check with a hard timeout so a hung connection cannot hang /ready. */
async function probe(fn: () => Promise<unknown>, ms = 2000): Promise<'ok' | 'error'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
      }),
    ]);
    return 'ok';
  } catch {
    return 'error';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const pkg = createRequire(import.meta.url)('../../package.json') as { version: string };

export type ApiDeps = {
  sql: Sql;
  redis: Redis;
  embedder: Embedder;
  registry: NetworkRegistry;
  rerank: { baseUrl?: string; model: string; defaultOn: boolean; topN: number };
  cacheTtlSeconds: number;
  embeddingDim: number;
  defaultDistanceMeters: number;
  geocoder?: Geocoder;
  radiusByPrecision?: Record<PlacePrecision, number>;
  /** Set when EXCHANGE_ENABLED=true: registers publish and purge, and discover includes copies. */
  exchange?: ExchangeConfig;
  /** Checks the Exchange Adapter's bearer token; without it no token is accepted. */
  adapterToken?: AdapterTokenVerifier;
  /** How discover orders local records and copies; default `merged`. */
  resultOrder?: 'merged' | 'own_first';
};

export type ApiReferenceOptions = { enabled: boolean; publicBaseUrl?: string };

export function buildServer(opts: {
  deps: ApiDeps;
  apiReference?: ApiReferenceOptions;
}): FastifyInstance {
  const apiReference = opts.apiReference ?? { enabled: true };
  const app = Fastify({
    // Never log a raw API key or bearer token.
    logger: { redact: ['req.headers["x-api-key"]', 'req.headers.authorization'] },
    // requestIdHeader:false so genReqId always runs and can length-cap an
    // inbound `x-request-id`.
    requestIdHeader: false,
    requestIdLogLabel: 'reqId',
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      if (typeof incoming === 'string' && incoming.length > 0 && incoming.length <= 200) {
        return incoming;
      }
      return `req-${randomUUID()}`;
    },
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.addHook('onRequest', async (req, reply) => {
    void reply.header('x-request-id', req.id);
  });

  // Maps Zod request-validation failures to the stable 400 VALIDATION_ERROR contract.
  app.setErrorHandler((err, _req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', message: err.message });
    }
    return reply.send(err);
  });

  // Swagger must register before the routes so its onRoute hook captures them.
  // The docs surface is env-gated; bluedots-docs is the always-available reference.
  if (apiReference.enabled) {
    app.register(fastifySwagger, {
      openapi: {
        info: {
          title: 'Signals Search API',
          version: pkg.version,
          description:
            'V1 search & discovery for Signals-DPG (pgvector + PostGIS). Meaning + geo + ' +
            'structured search over the shared Signals database. Auth: x-api-key header.',
        },
        // The public URL is deployment-specific; localhost is added for local dev.
        ...(apiReference.publicBaseUrl
          ? {
              servers: [
                {
                  url: apiReference.publicBaseUrl,
                  description: "Your deployment's public host (set per network instance)",
                },
                ...(apiReference.publicBaseUrl === 'http://localhost:3100'
                  ? []
                  : [{ url: 'http://localhost:3100', description: 'Local development' }]),
              ],
            }
          : {}),
        components: {
          securitySchemes: {
            apiKeyAuth: { type: 'apiKey', in: 'header', name: 'x-api-key' },
            bearerAuth: { type: 'http', scheme: 'bearer', description: "Exchange Adapter's Keycloak client-credentials token" },
          },
        },
        tags: [
          { name: 'search', description: 'Item search & discovery' },
          { name: 'relevance', description: 'Pairwise item relevance scoring' },
          { name: 'health', description: 'Operational probes' },
        ],
      },
      transform: jsonSchemaTransform,
    });
    // Scalar registers /api/reference as a 301 to /api/reference/. This rewrites
    // that handler in place so the bare URL serves the page with a 200.
    app.addHook('onRoute', (routeOptions) => {
      if (routeOptions.method === 'GET' && routeOptions.url === '/api/reference') {
        routeOptions.handler = async (req, reply) => {
          const res = await app.inject({ method: 'GET', url: '/api/reference/', headers: req.headers });
          reply.code(res.statusCode).headers(res.headers);
          return reply.send(res.rawPayload);
        };
      }
    });
    app.register(scalarApiReference, { routePrefix: '/api/reference' });
  }

  // Deferred so routes register after swagger's onRoute hook and appear in the spec.
  app.register(async (instance) => {
    instance.withTypeProvider<ZodTypeProvider>().get(
      '/health',
      {
        schema: {
          tags: ['health'],
          summary: 'Liveness probe',
          security: [],
          response: { 200: z.object({ status: z.string() }) },
        },
      },
      async () => ({ status: 'ok' }),
    );
    instance.withTypeProvider<ZodTypeProvider>().get(
      '/ready',
      {
        schema: {
          tags: ['health'],
          summary: 'Readiness probe — checks Postgres + Redis reachability',
          security: [],
          response: {
            200: z.object({ status: z.string() }),
            503: z.object({
              status: z.string(),
              checks: z.object({ postgres: z.string(), redis: z.string() }),
            }),
          },
        },
      },
      async (_req, reply) => {
        const [postgresStatus, redisStatus] = await Promise.all([
          probe(() => opts.deps.sql`select 1`),
          probe(() => opts.deps.redis.ping()),
        ]);
        if (postgresStatus === 'ok' && redisStatus === 'ok') {
          return { status: 'ready' };
        }
        return reply
          .code(503)
          .send({ status: 'not_ready', checks: { postgres: postgresStatus, redis: redisStatus } });
      },
    );
    registerSearchRoute(instance, opts.deps);
    registerRelevanceRoute(instance, opts.deps);
    if (opts.deps.exchange) registerExchangeRoutes(instance, opts.deps, opts.deps.exchange);
  });

  return app;
}
