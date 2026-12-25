-- Migration: Project stash_find_save_by_url to lightweight metadata columns
-- Created at: 2026-12-25
--
-- Why:
--  * stash_find_save_by_url previously returned `SETOF saves` with `SELECT *`,
--    which detoasted and transferred the full `content` body (up to 100 KB)
--    and the stored `fts` tsvector on every duplicate save lookup.
--  * Callers only read lightweight metadata (primarily `id`), so narrowing the
--    return type to the five metadata columns avoids unnecessary TOAST reads,
--    JSON serialization, and network transfer.
--
-- Postgres cannot change the return type of an existing function via
-- CREATE OR REPLACE, so we drop and recreate it with the same signature,
-- volatility, search_path, SECURITY INVOKER default, and grants.
--
-- Idempotent: safe to re-run.

DROP FUNCTION IF EXISTS stash_find_save_by_url(uuid, text);

CREATE FUNCTION stash_find_save_by_url(p_user_id uuid, p_url text)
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

GRANT EXECUTE ON FUNCTION stash_find_save_by_url(uuid, text) TO anon, authenticated;
