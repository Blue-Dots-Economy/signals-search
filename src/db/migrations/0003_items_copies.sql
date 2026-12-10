-- NOTE: authoritative copy lives in Signals-DPG
-- (apps/api/drizzle/0021_items_copies.sql); this is the dev/test mirror.
--
-- Records copied from other Blue Dots exchanges are stored in items and indexed
-- in item_search, like local records. A copy has item_network = the id of the
-- exchange it was copied from (its own partition, created at runtime by
-- signals-search), created_by = 'system' and expires_at set; a local record has
-- expires_at NULL.
--
-- items and "user" are Signals-DPG tables, so each statement runs only when the
-- table exists (a bare test database has neither).

DO $$
BEGIN
  IF to_regclass('public.items') IS NOT NULL THEN
    ALTER TABLE items ADD COLUMN IF NOT EXISTS expires_at timestamptz;
  END IF;
  IF to_regclass('public."user"') IS NOT NULL THEN
    INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
    VALUES ('system', 'System', NULL, false, now(), now())
    ON CONFLICT (id) DO NOTHING;
  END IF;
END
$$;
