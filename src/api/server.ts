import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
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
import { sendProblem } from './problem.js';

/** W3C Trace Context `traceparent`; group 1 is the trace id. */
const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;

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
    // Only the trace id of a well-formed W3C traceparent is logged, so logs can
    // be joined to the caller's trace.
    const traceparent = req.headers.traceparent;
    const traceId = typeof traceparent === 'string' ? TRACEPARENT.exec(traceparent)?.[1] : undefined;
    if (traceId) req.log = req.log.child({ trace_id: traceId });
  });

  // One handler shapes every error not sent by a route: request validation,
  // framework errors (body too large, bad content type) and crashes.
  app.setErrorHandler<FastifyError>((err, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      const errors = err.validation.map((v) => ({
        pointer: v.instancePath,
        code: v.keyword,
        detail: v.message ?? 'is invalid',
      }));
      return sendProblem(reply, 400, 'VALIDATION_ERROR', err.message, errors);
    }
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) {
      req.log.error({ err }, 'request failed');
      return sendProblem(reply, status, 'INTERNAL_ERROR', 'Internal Server Error');
    }
    return sendProblem(reply, status, err.code ?? 'BAD_REQUEST', err.message);
  });
  app.setNotFoundHandler((req, reply) =>
    sendProblem(reply, 404, 'NOT_FOUND', `Route ${req.method} ${req.url.split('?')[0]} not found`),
  );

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
    // Shared API standard probes. /health and /ready above stay for existing probes.
    const HealthSchema = z.object({
      status: z.enum(['ok', 'degraded', 'down']),
      checks: z.record(z.string(), z.enum(['ok', 'down'])),
    });
    instance.withTypeProvider<ZodTypeProvider>().get(
      '/health/live',
      {
        schema: {
          tags: ['health'],
          summary: 'Liveness probe: the process is up',
          operationId: 'healthLive',
          security: [],
          response: { 200: HealthSchema },
        },
      },
      async () => ({ status: 'ok' as const, checks: {} }),
    );
    instance.withTypeProvider<ZodTypeProvider>().get(
      '/health/ready',
      {
        schema: {
          tags: ['health'],
          summary: 'Readiness probe: Postgres and Redis are reachable (503 when either is down)',
          operationId: 'healthReady',
          security: [],
          response: { 200: HealthSchema, 503: HealthSchema },
        },
      },
      async (_req, reply) => {
        const [postgres, redis] = await Promise.all([
          probe(() => opts.deps.sql`select 1`),
          probe(() => opts.deps.redis.ping()),
        ]);
        const checks = {
          postgres: postgres === 'ok' ? ('ok' as const) : ('down' as const),
          redis: redis === 'ok' ? ('ok' as const) : ('down' as const),
        };
        const up = checks.postgres === 'ok' && checks.redis === 'ok';
        return reply.code(up ? 200 : 503).send({ status: up ? 'ok' : 'down', checks });
      },
    );
    registerSearchRoute(instance, opts.deps);
    registerRelevanceRoute(instance, opts.deps);
    if (opts.deps.exchange) registerExchangeRoutes(instance, opts.deps, opts.deps.exchange);
  });

  return app;
}
