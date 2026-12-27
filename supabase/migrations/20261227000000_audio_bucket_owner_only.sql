-- Migration: Article audio is readable only by the owner of the article
-- Created at: 2026-12-27
--
-- The `audio` bucket was set up by hand in single-user days: public, with a
-- policy that let anyone read, list, replace, or delete every file. The
-- multi-user lockdown closed the tables but not this bucket.
--
-- Files are named `<save id>.mp3`, so the owner of a file is the owner of that
-- save. Writes come only from podcast/article_audio.py, which uses the
-- service-role key and bypasses RLS, so users get no write policy. The web app
-- plays audio through signed URLs, which need only the SELECT policy below.
--
-- Idempotent: safe to re-run.

INSERT INTO storage.buckets (id, name, public)
VALUES ('audio', 'audio', false)
ON CONFLICT (id) DO UPDATE SET public = false;

DROP POLICY IF EXISTS "Allow all access to audio bucket" ON storage.objects;

DROP POLICY IF EXISTS "Save owner can read article audio" ON storage.objects;
CREATE POLICY "Save owner can read article audio" ON storage.objects
    FOR SELECT TO authenticated
    USING (
        bucket_id = 'audio'
        AND EXISTS (
            SELECT 1 FROM public.saves s
            WHERE s.user_id = auth.uid()
              AND s.id::text || '.mp3' = storage.objects.name
        )
    );
