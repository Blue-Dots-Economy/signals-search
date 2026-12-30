import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { ApiDeps } from './server.js';
import type { ExchangeConfig } from '../config.js';
import { ErrorSchema } from './schemas.js';
import { authenticateApiKey } from './auth.js';
import { bearerToken } from './adapter_token.js';
import { publishRecords } from '../exchange/publish.js';
import { dropCopyPartition, InvalidExchangeIdError } from '../exchange/partition.js';
import { clearResultCache } from './result_cache.js';

const ScopeSchema = z.object({
  item_network: z.string().min(1),
  item_domain: z.string().min(1),
  item_type: z.string().min(1),
});

const LocationSchema = z.object({ lat: z.number(), lng: z.number(), label: z.string().optional() });

const PublishRecordSchema = ScopeSchema.extend({
  // z.guid(), as for item ids elsewhere in this API, lower-cased as Postgres
  // returns a uuid, so ids compare equal to the stored ones.
  item_id: z.guid().transform((id) => id.toLowerCase()),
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
  rejected: z.array(z.object({ item_id: z.string(), reason: z.string(), fields: z.array(z.string()).optional() })),
});

/** Publish and purge accept only the Exchange Adapter's Keycloak token. An
 *  x-api-key, including one the Adapter used to hold, is never enough. */
export async function requireAdapter(
  deps: ApiDeps, request: FastifyRequest, reply: FastifyReply,
): Promise<boolean> {
  const token = bearerToken(request);
  if (token !== undefined) {
    if (token && deps.adapterToken && (await deps.adapterToken(token))) return true;
    await reply.code(401).send({ error: 'UNAUTHORIZED', message: 'valid bearer token required' });
    return false;
  }
  const caller = await authenticateApiKey(deps.sql, request.headers['x-api-key'] as string | undefined);
  if (!caller) {
    await reply.code(401).send({ error: 'UNAUTHORIZED', message: 'valid bearer token required' });
    return false;
  }
  await reply.code(403).send({ error: 'FORBIDDEN_CALLER', message: 'only the Exchange Adapter may call this' });
  return false;
}

/** Why copies cannot be stored or purged under this id, or undefined. A local
 *  network's partition or this exchange's own records must never be touched. */
function refusedExchangeId(deps: ApiDeps, exchange: ExchangeConfig, exchangeId: string): string | undefined {
  if (exchangeId === exchange.exchangeId) return `${exchangeId} is this exchange`;
  if (deps.registry.networkIds().includes(exchangeId)) return `${exchangeId} is a network id`;
  return undefined;
}

// A page of long records (job postings) passes Fastify's 1 MB default; the
// Adapter halves a page refused as larger than this.
const PUBLISH_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

export function registerExchangeRoutes(app: FastifyInstance, deps: ApiDeps, exchange: ExchangeConfig): void {
  app.withTypeProvider<ZodTypeProvider>().post('/v1/publish', {
    bodyLimit: PUBLISH_BODY_LIMIT_BYTES,
    schema: {
      tags: ['exchange'],
      summary: 'Store a page of records copied from another exchange (Exchange Adapter only)',
      description:
        'Each record is kept to its public fields and stored in items under item_network = sourceExchangeId ' +
        '(that exchange\'s partition, created on its first publish), owned by the system user, with expires_at = now + ttlSeconds; ' +
        'new or changed records are queued for indexing. With complete=true (the run\'s last page), ' +
        'records of that exchange and scope not refreshed by this syncRunId are deleted; when the run\'s earlier pages are unknown here ' +
        '(none arrived, or their record was lost), nothing is deleted and the copies lapse at their expiry. ' +
        'A record whose item_id is not a UUID, whose URLs are not http(s) or whose locations are out of range is rejected as INVALID_FIELDS. ' +
        'A body over 10 MB is refused with 413.',
      security: [{ bearerAuth: [] }],
      body: PublishRequestSchema.extend({
        records: z.array(PublishRecordSchema).max(exchange.publishMaxRecords),
      }),
      response: { 200: PublishResponseSchema, 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema },
    },
  }, async (request, reply) => {
    if (!(await requireAdapter(deps, request, reply))) return reply;
    const body = request.body;
    if (body.sourceExchangeId === exchange.exchangeId) {
      return reply.code(400).send({ error: 'PUBLISH_FROM_SELF', message: 'sourceExchangeId is this exchange' });
    }
    const refused = refusedExchangeId(deps, exchange, body.sourceExchangeId);
    if (refused) return reply.code(400).send({ error: 'INVALID_EXCHANGE_ID', message: refused });
    const { item_network, item_domain, item_type } = body.scope;
    // Copies are stored only under the exchange network's item schemas.
    if (item_network !== exchange.networkId) {
      return reply.code(404).send({ error: 'UNSERVED_DOMAIN', message: `${item_network} is not this exchange's network` });
    }
    if (!deps.registry.itemSchema(item_network, item_domain, item_type)) {
      return reply.code(404).send({ error: 'UNSERVED_DOMAIN', message: `${item_network}/${item_domain}/${item_type} is not served here` });
    }
    try {
      const result = await publishRecords(
        { sql: deps.sql, redis: deps.redis, registry: deps.registry, stream: exchange.ingestStream },
        body,
      );
      // Deleted copies must not be served from cached discover pages.
      if (result.deleted > 0) await clearResultCache(deps.redis);
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof InvalidExchangeIdError) {
        return reply.code(400).send({ error: 'INVALID_EXCHANGE_ID', message: err.message });
      }
      throw err;
    }
  });

  app.withTypeProvider<ZodTypeProvider>().delete('/v1/exchanges/:exchangeId/records', {
    schema: {
      tags: ['exchange'],
      summary: 'Delete every record copied from one exchange (Exchange Adapter only)',
      description: 'Deletes that exchange\'s index rows, then detaches and drops its partitions of items. A network id or this exchange\'s id is refused with 400 INVALID_EXCHANGE_ID.',
      security: [{ bearerAuth: [] }],
      params: z.object({ exchangeId: z.string().min(1) }),
      response: { 200: z.object({ deleted: z.number().int() }), 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema },
    },
  }, async (request, reply) => {
    if (!(await requireAdapter(deps, request, reply))) return reply;
    const refused = refusedExchangeId(deps, exchange, request.params.exchangeId);
    if (refused) return reply.code(400).send({ error: 'INVALID_EXCHANGE_ID', message: refused });
    const deleted = await dropCopyPartition(deps.sql, request.params.exchangeId);
    await clearResultCache(deps.redis);
    return reply.code(200).send({ deleted });
  });
}
