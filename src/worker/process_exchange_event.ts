import type { Sql } from 'postgres';
import type { Embedder } from '../embedding/provider.js';
import type { VectorizeField } from '../config/vectorize_fields.js';
import type { ItemEvent } from '../ingest/stream_consumer.js';
import { ExchangeItemSearchRepo } from '../db/exchange_item_search_repo.js';
import { indexItem, type SourceItem } from '../ingest/index_item.js';

/** Indexes one copied record: the exchange-stream counterpart of processEvent,
 *  reading exchange_items and writing exchange_item_search through the same
 *  indexItem (no embed when the content hash is unchanged). */
export async function processExchangeEvent(args: {
  event: ItemEvent;
  sql: Sql;
  dim: number;
  embedder: Embedder;
  fieldsFor: (n: string, d: string, t: string) => VectorizeField[];
  modelVersion: string;
}): Promise<void> {
  const { event, sql, dim, embedder, fieldsFor, modelVersion } = args;
  if (!event.exchange_id) throw new Error('exchange event without exchange_id');
  const repo = new ExchangeItemSearchRepo(sql, dim, event.exchange_id);
  const key = {
    item_network: event.item_network, item_domain: event.item_domain,
    item_type: event.item_type, item_id: event.item_id,
  };
  if (event.op === 'delete') {
    await repo.delete(key);
    return;
  }
  const rows = await sql<SourceItem[]>`
    SELECT item_network, item_domain, item_type, item_id::text AS item_id, item_state, item_locations, lifecycle_status,
           extract(epoch FROM updated_at)::text AS updated_at_epoch
    FROM exchange_items
    WHERE exchange_id = ${event.exchange_id} AND item_network = ${key.item_network}
      AND item_domain = ${key.item_domain} AND item_type = ${key.item_type} AND item_id = ${key.item_id}
    LIMIT 1`;
  if (rows.length === 0) return;
  const item = rows[0];
  await indexItem({ item, fields: fieldsFor(item.item_network, item.item_domain, item.item_type), embedder, repo, modelVersion });
}
