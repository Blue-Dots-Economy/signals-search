-- NOTE: authoritative copy lives in Signals-DPG (schema bundle + a Drizzle migration);
-- this is the dev/test mirror. Keep the comments identical.
--
-- Table-standard comments for item_search (comment-only; no column changes).
-- Personal data: no column holds a direct identifier. `embedding` and `geo` are
-- derived from item content and location, so they are treated as private.

COMMENT ON TABLE item_search IS
  'Search read model, one row per item: embedding, location and index bookkeeping. Written by the signals-search ingestion worker, read by POST /v1/search. Rebuildable from items. Retention: a row lives as long as its item and is deleted when the item is deleted.';

COMMENT ON COLUMN item_search.item_network IS
  'Network of the indexed item (e.g. yellow_dot); first part of the primary key and the items key. Personal data: none.';
COMMENT ON COLUMN item_search.item_domain IS
  'Domain of the indexed item; second part of the primary key and the items key. Personal data: none.';
COMMENT ON COLUMN item_search.item_type IS
  'Schema-typed item type of the indexed item (e.g. profile_1.0); third part of the primary key and the items key. Personal data: none.';
COMMENT ON COLUMN item_search.item_id IS
  'Id of the indexed item in items; last part of the primary key. Personal data: none.';
COMMENT ON COLUMN item_search.embedding IS
  'Vector (1024 dimensions) of the item fields marked vectorize in the network schema, for cosine similarity ranking. NULL when the item has no vectorizable content. Personal data: private, derived from item content.';
COMMENT ON COLUMN item_search.geo IS
  'Item locations as a MultiPoint (WGS 84 lon/lat), used for distance filters and sorting. NULL when the item has no location. Personal data: private, derived from item location.';
COMMENT ON COLUMN item_search.lifecycle_status IS
  'Copy of the item lifecycle status (draft, live, paused). Search only returns live rows. Personal data: none.';
COMMENT ON COLUMN item_search.model_version IS
  'Embedding model that produced the vector, so rows can be re-embedded after a model change. Personal data: none.';
COMMENT ON COLUMN item_search.content_hash IS
  'Hash of the content that was embedded; when it is unchanged the worker skips the embedding call. Personal data: none.';
COMMENT ON COLUMN item_search.indexed_at IS
  'When the worker last wrote this row (write time, after embedding). Used for freshness monitoring and as the recency order when no sort is given. Personal data: none.';
COMMENT ON COLUMN item_search.source_updated_at IS
  'The items.updated_at version that was indexed. The sweep re-indexes a row when items.updated_at is later than this. NULL means indexed before the column existed; the sweep falls back to indexed_at. Personal data: none.';
