-- Migration: Generic allowlist error copy & friend invite revocation
-- Created at: 2026-12-25
--
-- 1. Update enforce_email_allowlist() so rejected sign-ups direct visitors to
--    ask any current member from Settings instead of hardcoding the owner's name.
-- 2. Add revoke_invite(p_email) so a member can remove an unjoined invite they
--    created (e.g. to fix a typo) and recover one slot of their 3-invite cap.
--
-- allowed_emails keeps RLS enabled with no client policies; revoke_invite() is
-- SECURITY DEFINER and deletes only rows where invited_by = auth.uid() and no
-- matching auth.users record exists.
--
-- Idempotent: safe to re-run.

CREATE OR REPLACE FUNCTION public.enforce_email_allowlist()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF NEW.email IS NULL
       OR NOT EXISTS (
           SELECT 1 FROM allowed_emails WHERE email = lower(NEW.email)
       )
    THEN
        RAISE EXCEPTION 'Stash is invite-only right now. Ask a current member to invite % from Settings.', NEW.email
            USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;

-- Removes an unjoined allowlist entry created by the caller and returns the
-- updated my_invites() payload. Refuses rows owned by anyone else or rows
-- whose invitee has already signed up.
CREATE OR REPLACE FUNCTION public.revoke_invite(p_email text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid   uuid := auth.uid();
    v_email text := lower(btrim(coalesce(p_email, '')));
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Sign in to manage invites.' USING ERRCODE = '42501';
    END IF;

    IF v_email = '' THEN
        RAISE EXCEPTION 'That doesn''t look like an email address.' USING ERRCODE = '22023';
    END IF;

    -- Share the same per-user lock key as invite_friend() so concurrent
    -- invite/revoke calls serialize cleanly around the 3-invite cap.
    PERFORM pg_advisory_xact_lock(hashtext('invite_friend:' || v_uid::text));

    IF NOT EXISTS (
        SELECT 1 FROM allowed_emails
         WHERE email = v_email AND invited_by = v_uid
    ) THEN
        RAISE EXCEPTION 'Invite not found.' USING ERRCODE = 'P0002';
    END IF;

    IF EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email) = v_email) THEN
        RAISE EXCEPTION 'That person has already joined Stash.' USING ERRCODE = '22023';
    END IF;

    DELETE FROM allowed_emails
     WHERE email = v_email
       AND invited_by = v_uid
       AND NOT EXISTS (
           SELECT 1 FROM auth.users u WHERE lower(u.email) = allowed_emails.email
       );

    RETURN public.my_invites();
END;
$$;

REVOKE ALL ON FUNCTION public.revoke_invite(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_invite(text) TO authenticated;
