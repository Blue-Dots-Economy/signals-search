-- NOTE: authoritative copy lives in Signals-DPG
-- (apps/api/drizzle/0059_items_copies.sql); this is the dev/test mirror.
--
-- Records copied from other Blue Dots exchanges are stored in items and indexed
-- in item_search, like local records. A copy has item_network = the id of the
-- exchange it was copied from (its own partition, created at runtime by
-- signals-search), created_by = the system account and expires_at set; a local
-- record has expires_at NULL.
--
-- items and users are Signals-DPG tables, so each statement runs only when the
-- table exists (a bare test database has neither).

DO $$
BEGIN
  IF to_regclass('public.items') IS NOT NULL THEN
    ALTER TABLE items ADD COLUMN IF NOT EXISTS expires_at timestamptz;
  END IF;
  IF to_regclass('public.users') IS NOT NULL THEN
    INSERT INTO users (id, account_type, created_by, updated_by)
    VALUES ('00000000-0000-4000-8000-000000000001', 'service', 'service:migration', 'service:migration')
    ON CONFLICT (id) DO NOTHING;
  END IF;
END
$$;
