-- Migration: Project save-page dedup RPCs and add atomic pre-scrape duplicate bump
-- Created at: 2026-12-27
--
-- Why:
--  * stash_find_save_by_url previously returned `SETOF saves` with `SELECT *`,
--    which detoasted and transferred the full `content` body (up to 100 KB)
--    and the stored `fts` tsvector on every duplicate save lookup.
--  * Re-saving an existing URL or re-importing a bookmark CSV used to run full
--    HTML scraping, Wayback fallbacks, and double DOM parsing inside the
--    `save-page` Edge Function before the BEFORE INSERT trigger
--    (`stash_dedup_save`) discarded the scraped body.
--  * Combining both optimizations in one migration ensures both RPCs return
--    only the five lightweight metadata columns (`id`, `url`, `title`,
--    `site_name`, `created_at`) without `SELECT *` or `RETURNING *`.
--
-- Postgres cannot change the return type of an existing function via
-- CREATE OR REPLACE, so we drop and recreate both functions cleanly.
--
-- Idempotent: safe to re-run.

-- ---------------------------------------------------------------------------
-- 1. Narrow stash_find_save_by_url to lightweight metadata columns
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.stash_find_save_by_url(uuid, text);

CREATE FUNCTION public.stash_find_save_by_url(p_user_id uuid, p_url text)
RETURNS TABLE (
  id uuid,
  url text,
  title text,
  site_name text,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT id, url, title, site_name, created_at
  FROM saves
  WHERE user_id = p_user_id
    AND highlight IS NULL
    AND url IS NOT NULL
    AND stash_normalize_url(url) = stash_normalize_url(p_url)
  ORDER BY created_at DESC
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.stash_find_save_by_url(uuid, text) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Atomic pre-scrape duplicate bump RPC returning lightweight metadata
--
-- Rules preserved from `stash_dedup_save()`:
--  * Matches only non-highlight saves via `saves_user_normalized_url_uniq`
--    (user_id, stash_normalize_url(url)) WHERE url IS NOT NULL AND highlight IS NULL.
--  * Requires non-empty `content` (`content IS NOT NULL AND length(btrim(content)) > 0`)
--    so link-only saves still fall through to scraping and backfill.
--  * Uses GREATEST(created_at, coalesce(p_created_at, now())) so an older
--    timestamp from CSV import never drags a save backwards.
--  * Resets `is_archived = false` and bumps `updated_at = now()`.
--  * Restricted to `service_role` (called only by server-side Edge Functions).
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.stash_bump_existing_save(uuid, text, timestamptz);

CREATE FUNCTION public.stash_bump_existing_save(
  p_user_id uuid,
  p_url text,
  p_created_at timestamptz DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  url text,
  title text,
  site_name text,
  created_at timestamptz
)
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  UPDATE saves
  SET created_at  = GREATEST(created_at, coalesce(p_created_at, now())),
      updated_at  = now(),
      is_archived = false
  WHERE user_id = p_user_id
    AND highlight IS NULL
    AND url IS NOT NULL
    AND stash_normalize_url(url) = stash_normalize_url(p_url)
    AND content IS NOT NULL
    AND length(btrim(content)) > 0
  RETURNING id, url, title, site_name, created_at;
$$;

COMMENT ON FUNCTION public.stash_bump_existing_save(uuid, text, timestamptz) IS
  'Atomically bumps created_at and unarchives an existing non-highlight save with non-empty content, returning lightweight metadata so save-page can short-circuit scraping.';

REVOKE ALL ON FUNCTION public.stash_bump_existing_save(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stash_bump_existing_save(uuid, text, timestamptz) TO service_role;
