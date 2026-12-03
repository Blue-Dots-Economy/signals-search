import postgres from 'postgres';
import { Redis } from 'ioredis';
import { loadConfig } from '../config.js';
import { runMigrations, assertSchemaReady, assertExchangeSchemaReady } from '../db/migrate.js';
import { ItemSearchRepo, ITEM_SEARCH_VECTOR_DIM } from '../db/item_search_repo.js';
import { OpenAiCompatibleEmbedder } from '../embedding/provider.js';
import { ensureConsumerGroup, readBatch, ackMessages, reclaimPending, getDeliveryCount, parkToDlq, type ItemEvent } from '../ingest/stream_consumer.js';
import { composeModelVersion } from '../ingest/model_version.js';
import { processEvent } from './process_event.js';
import { processExchangeEvent } from './process_exchange_event.js';
import { runSweep, sweepOrphans, runExchangeSweep, sweepExchangeOrphans } from '../ingest/sweep.js';
import { deleteExpiredCopies } from '../exchange/expiry.js';
import { loadNetworkRegistry } from '../config/network_registry.js';
import { makeGuarded } from './guarded.js';
import { WorkerHeartbeat, startWorkerHealthServer } from './health.js';

async function main() {
  const cfg = loadConfig();
  if (cfg.embedding.dim !== ITEM_SEARCH_VECTOR_DIM) {
    throw new Error(
      `EMBEDDING_DIM=${cfg.embedding.dim} but item_search.embedding is vector(${ITEM_SEARCH_VECTOR_DIM}); ` +
      `a different embedding dimension requires a new migration.`,
    );
  }
  const sql = postgres(cfg.databaseUrl, { max: 8 });
  const redis = new Redis(cfg.redisUrl);
  const repo = new ItemSearchRepo(sql, cfg.embedding.dim);
  const embedder = new OpenAiCompatibleEmbedder(cfg.embedding);
  const modelVersion = composeModelVersion(
    cfg.embedding.model,
    cfg.embedding.dim,
    cfg.embedding.servingVersion,
  );
  const registry = await loadNetworkRegistry(cfg.networkConfigPath);
  const fieldsFor = (n: string, d: string, t: string) => registry.vectorizeFields(n, d, t);

  const exchange = cfg.exchange;
  if (cfg.runMigrations) {
    await runMigrations(cfg.databaseUrl);
  } else {
    await assertSchemaReady(cfg.databaseUrl);
    if (exchange) await assertExchangeSchemaReady(cfg.databaseUrl);
  }
  await ensureConsumerGroup(redis, cfg.ingest.stream, cfg.ingest.consumerGroup);
  if (exchange) await ensureConsumerGroup(redis, exchange.ingestStream, cfg.ingest.consumerGroup);

  const dim = cfg.embedding.dim;
  const sweep = async () => {
    try {
      await runSweep({ sql, repo, embedder, fieldsFor, modelVersion, batchSize: cfg.sweep.batchSize });
      await sweepOrphans(sql);
      if (exchange) {
        await runExchangeSweep({ sql, dim, embedder, fieldsFor, modelVersion, batchSize: cfg.sweep.batchSize });
        await sweepExchangeOrphans(sql);
      }
    } catch (err) {
      console.error('sweep failed', err);
    }
  };
  await sweep();
  const guardedSweep = makeGuarded(sweep);
  const sweepTimer = setInterval(guardedSweep, cfg.sweep.intervalMs);

  const expire = async () => {
    try {
      const deleted = await deleteExpiredCopies(sql);
      if (deleted > 0) console.log('expired copies deleted', deleted);
    } catch (err) {
      console.error('expiry failed', err);
    }
  };
  const expiryTimer = exchange ? setInterval(makeGuarded(expire), exchange.expiryIntervalMs) : undefined;

  // A wedged loop turns /ready into a 503 instead of looking healthy forever.
  const heartbeat = new WorkerHeartbeat(cfg.worker.heartbeatStaleMs);
  const healthServer = startWorkerHealthServer(cfg.worker.healthPort, heartbeat);
  heartbeat.markBooted();

  // The loop exits after its current XREADGROUP block (<= 5s), then cleans up.
  let stopping = false;
  const requestStop = (signal: string) => {
    console.log('worker received', signal, '— shutting down');
    stopping = true;
  };
  process.on('SIGTERM', () => requestStop('SIGTERM'));
  process.on('SIGINT', () => requestStop('SIGINT'));

  type Source = {
    stream: string; dlqStream: string;
    handle: (event: ItemEvent) => Promise<void>;
  };
  const sources: Source[] = [{
    stream: cfg.ingest.stream, dlqStream: cfg.ingest.dlqStream,
    handle: (event) => processEvent({ event, sql, repo, embedder, fieldsFor, modelVersion }),
  }];
  if (exchange) {
    sources.push({
      stream: exchange.ingestStream, dlqStream: exchange.dlqStream,
      handle: (event) => processExchangeEvent({ event, sql, dim, embedder, fieldsFor, modelVersion }),
    });
  }
  // Each source blocks in turn, so the total block per pass stays near 5s.
  const blockMs = Math.floor(5000 / sources.length);
  const { consumerGroup: group, consumerName, pelMinIdleMs, dlqMaxLen, maxDeliveries } = cfg.ingest;

  const drain = async ({ stream, dlqStream, handle }: Source) => {
    // Reclaimed (stranded by a dead consumer) and fresh messages share the same
    // idempotent process+ack path.
    const reclaimed = await reclaimPending(redis, stream, group, consumerName, pelMinIdleMs, 50)
      .catch((err) => { console.error('reclaimPending failed', stream, err); return []; });
    const fresh = await readBatch(redis, stream, group, consumerName, 50, blockMs);
    for (const msg of [...reclaimed, ...fresh]) {
      // Schema-invalid events are permanent poison: dead-letter and ack at once.
      if (msg.event === null) {
        console.error('invalid ingestion event; dead-lettering', stream, msg.id, msg.parseError);
        await parkToDlq(redis, dlqStream, dlqMaxLen, msg, `invalid: ${msg.parseError ?? 'unknown'}`);
        await ackMessages(redis, stream, group, [msg.id]);
        continue;
      }
      try {
        await handle(msg.event);
        await ackMessages(redis, stream, group, [msg.id]);
      } catch (err) {
        // Left unacked to retry, until maxDeliveries: then it is dead-lettered so
        // a reliably failing message cannot loop forever burning embeds.
        const deliveries = await getDeliveryCount(redis, stream, group, msg.id).catch(() => 0);
        if (deliveries >= maxDeliveries) {
          console.error('event failed >= maxDeliveries; dead-lettering', stream, msg.id, deliveries, err);
          await parkToDlq(redis, dlqStream, dlqMaxLen, msg, `failed after ${deliveries} deliveries: ${err instanceof Error ? err.message : String(err)}`);
          await ackMessages(redis, stream, group, [msg.id]);
        } else {
          console.error('event failed; leaving unacked for retry', stream, msg.id, deliveries, err);
        }
      }
      heartbeat.mark();
    }
  };

  while (!stopping) {
    heartbeat.mark();
    for (const source of sources) {
      if (stopping) break;
      await drain(source);
    }
  }

  clearInterval(sweepTimer);
  if (expiryTimer) clearInterval(expiryTimer);
  await new Promise<void>((resolve) => healthServer.close(() => resolve()));
  await redis.quit().catch(() => redis.disconnect());
  await sql.end({ timeout: 5 });
  console.log('worker shutdown complete');
}

main().then(() => process.exit(0)).catch((err) => { console.error('worker crashed', err); process.exit(1); });
