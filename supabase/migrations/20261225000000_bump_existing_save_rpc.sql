-- Migration: Atomic pre-scrape duplicate bump RPC
-- Created at: 2026-12-25
--
-- Why:
--  * Re-saving an existing URL or re-importing a bookmark CSV used to run full
--    HTML scraping, Wayback fallbacks, and double DOM parsing inside the
--    `save-page` Edge Function before the BEFORE INSERT trigger
--    (`stash_dedup_save`) discarded the scraped body.
--  * Checking and bumping an already-scraped non-highlight save in a single
--    atomic Postgres round-trip eliminates redundant upstream fetches while
--    preserving exact behavioral equivalence with `stash_dedup_save()`.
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
--
-- Idempotent: safe to re-run.

CREATE OR REPLACE FUNCTION public.stash_bump_existing_save(
  p_user_id uuid,
  p_url text,
  p_created_at timestamptz DEFAULT NULL
)
RETURNS SETOF saves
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
  RETURNING *;
$$;

COMMENT ON FUNCTION public.stash_bump_existing_save(uuid, text, timestamptz) IS
  'Atomically bumps created_at and unarchives an existing non-highlight save with non-empty content so save-page can short-circuit scraping.';

REVOKE ALL ON FUNCTION public.stash_bump_existing_save(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stash_bump_existing_save(uuid, text, timestamptz) TO service_role;
