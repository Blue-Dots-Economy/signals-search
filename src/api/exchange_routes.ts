import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { ApiDeps } from './server.js';
import type { ExchangeConfig } from '../config.js';
import { ErrorSchema } from './schemas.js';
import { authenticateApiKey } from './auth.js';
import { publishRecords } from '../exchange/publish.js';
import { deleteExchangeCopies } from '../exchange/expiry.js';

const ScopeSchema = z.object({
  item_network: z.string().min(1),
  item_domain: z.string().min(1),
  item_type: z.string().min(1),
});

const LocationSchema = z.object({ lat: z.number(), lng: z.number(), label: z.string().optional() });

const PublishRecordSchema = ScopeSchema.extend({
  // z.guid(), as for item ids elsewhere in this API.
  item_id: z.guid(),
  item_state: z.record(z.string(), z.unknown()),
  item_locations: z.array(LocationSchema).default([]),
  item_instance_url: z.string().min(1),
  item_schema_url: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
  lifecycle_status: z.string().min(1),
});

export const PublishRequestSchema = z.object({
  sourceExchangeId: z.string().min(1),
  syncRunId: z.guid(),
  ttlSeconds: z.number().int().min(60).max(2_592_000),
  scope: ScopeSchema,
  records: z.array(PublishRecordSchema),
  complete: z.boolean().default(false),
});

const PublishResponseSchema = z.object({
  accepted: z.number().int(),
  unchanged: z.number().int(),
  deleted: z.number().int(),
  rejected: z.array(z.object({ item_id: z.string(), reason: z.string() })),
});

/** Sync, publish and purge accept only the Exchange Adapter's API key. */
export async function requireAdapter(
  deps: ApiDeps, exchange: ExchangeConfig, apiKey: string | undefined, reply: FastifyReply,
): Promise<boolean> {
  const caller = await authenticateApiKey(deps.sql, apiKey);
  if (!caller) {
    await reply.code(401).send({ error: 'UNAUTHORIZED', message: 'valid x-api-key required' });
    return false;
  }
  if (caller.userId !== exchange.adapterUserId) {
    await reply.code(403).send({ error: 'FORBIDDEN_CALLER', message: 'only the Exchange Adapter may call this' });
    return false;
  }
  return true;
}

/** Drops cached discover pages, so purged copies are not served from the cache. */
async function clearResultCache(deps: ApiDeps): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await deps.redis.scan(cursor, 'MATCH', 'search:*', 'COUNT', 500);
    if (keys.length > 0) await deps.redis.del(...keys);
    cursor = next;
  } while (cursor !== '0');
}

export function registerExchangeRoutes(app: FastifyInstance, deps: ApiDeps, exchange: ExchangeConfig): void {
  app.withTypeProvider<ZodTypeProvider>().post('/v1/publish', {
    schema: {
      tags: ['exchange'],
      summary: 'Store a page of records copied from another exchange (Exchange Adapter only)',
      description:
        'Each record is kept to its public fields and stored with expires_at = now + ttlSeconds; ' +
        'new or changed records are queued for indexing. With complete=true (the run\'s last page), ' +
        'records of that exchange and scope not refreshed by this syncRunId are deleted.',
      security: [{ apiKeyAuth: [] }],
      body: PublishRequestSchema.extend({
        records: z.array(PublishRecordSchema).max(exchange.publishMaxRecords),
      }),
      response: { 200: PublishResponseSchema, 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema },
    },
  }, async (request, reply) => {
    if (!(await requireAdapter(deps, exchange, request.headers['x-api-key'] as string | undefined, reply))) return reply;
    const body = request.body;
    if (body.sourceExchangeId === exchange.exchangeId) {
      return reply.code(400).send({ error: 'PUBLISH_FROM_SELF', message: 'sourceExchangeId is this exchange' });
    }
    const { item_network, item_domain, item_type } = body.scope;
    if (!deps.registry.itemSchema(item_network, item_domain, item_type)) {
      return reply.code(404).send({ error: 'UNSERVED_DOMAIN', message: `${item_network}/${item_domain}/${item_type} is not served here` });
    }
    const result = await publishRecords(
      { sql: deps.sql, redis: deps.redis, registry: deps.registry, stream: exchange.ingestStream },
      body,
    );
    return reply.code(200).send(result);
  });

  app.withTypeProvider<ZodTypeProvider>().delete('/v1/exchanges/:exchangeId/records', {
    schema: {
      tags: ['exchange'],
      summary: 'Delete every record copied from one exchange (Exchange Adapter only)',
      security: [{ apiKeyAuth: [] }],
      params: z.object({ exchangeId: z.string().min(1) }),
      response: { 200: z.object({ deleted: z.number().int() }), 401: ErrorSchema, 403: ErrorSchema },
    },
  }, async (request, reply) => {
    if (!(await requireAdapter(deps, exchange, request.headers['x-api-key'] as string | undefined, reply))) return reply;
    const deleted = await deleteExchangeCopies(deps.sql, request.params.exchangeId);
    await clearResultCache(deps);
    return reply.code(200).send({ deleted });
  });
}
