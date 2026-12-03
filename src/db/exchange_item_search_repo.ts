import type { Sql } from 'postgres';
import type { ItemKey, UpsertInput } from './item_search_repo.js';

function toVectorLiteral(v: number[]): string {
  return `[${v.join(',')}]`;
}

function toMultipointWkt(locs: UpsertInput['locations']): string | null {
  if (locs.length === 0) return null;
  return `MULTIPOINT(${locs.map((l) => `${l.lng} ${l.lat}`).join(',')})`;
}

/**
 * exchange_item_search, the index of the records copied from one exchange. The
 * same methods as ItemSearchRepo, so `indexItem` runs unchanged; every key is
 * scoped by the exchange that holds the record.
 */
export class ExchangeItemSearchRepo {
  constructor(private readonly sql: Sql, private readonly dim: number, readonly exchangeId: string) {}

  async upsert(input: UpsertInput): Promise<void> {
    if (input.embedding !== null && input.embedding.length !== this.dim) {
      throw new Error(`embedding dim ${input.embedding.length} != ${this.dim}`);
    }
    const vec = input.embedding === null ? null : toVectorLiteral(input.embedding);
    const wkt = toMultipointWkt(input.locations);
    await this.sql`
      INSERT INTO exchange_item_search
        (exchange_id, item_network, item_domain, item_type, item_id, embedding, geo, lifecycle_status, model_version, content_hash, indexed_at, source_updated_at)
      VALUES (
        ${this.exchangeId}, ${input.item_network}, ${input.item_domain}, ${input.item_type}, ${input.item_id},
        ${vec === null ? this.sql`NULL` : this.sql`${vec}::vector`},
        ${wkt ? this.sql`ST_SetSRID(ST_GeomFromText(${wkt}), 4326)::geography` : this.sql`NULL`},
        ${input.lifecycleStatus}, ${input.modelVersion}, ${input.contentHash}, now(), to_timestamp(${input.sourceUpdatedAtEpoch}::numeric)
      )
      ON CONFLICT (exchange_id, item_network, item_domain, item_type, item_id) DO UPDATE SET
        embedding = EXCLUDED.embedding,
        geo = EXCLUDED.geo,
        lifecycle_status = EXCLUDED.lifecycle_status,
        model_version = EXCLUDED.model_version,
        content_hash = EXCLUDED.content_hash,
        indexed_at = now(),
        source_updated_at = EXCLUDED.source_updated_at`;
  }

  async markSourceVersion(key: ItemKey, sourceUpdatedAtEpoch: string): Promise<void> {
    await this.sql`
      UPDATE exchange_item_search SET source_updated_at = to_timestamp(${sourceUpdatedAtEpoch}::numeric)
      WHERE exchange_id = ${this.exchangeId} AND item_network = ${key.item_network}
        AND item_domain = ${key.item_domain} AND item_type = ${key.item_type} AND item_id = ${key.item_id}`;
  }

  async getContentHash(key: ItemKey): Promise<string | null> {
    const rows = await this.sql<{ content_hash: string | null }[]>`
      SELECT content_hash FROM exchange_item_search
      WHERE exchange_id = ${this.exchangeId} AND item_network = ${key.item_network}
        AND item_domain = ${key.item_domain} AND item_type = ${key.item_type} AND item_id = ${key.item_id}
      LIMIT 1`;
    return rows[0]?.content_hash ?? null;
  }

  async delete(key: ItemKey): Promise<void> {
    await this.sql`
      DELETE FROM exchange_item_search
      WHERE exchange_id = ${this.exchangeId} AND item_network = ${key.item_network}
        AND item_domain = ${key.item_domain} AND item_type = ${key.item_type} AND item_id = ${key.item_id}`;
  }
}
