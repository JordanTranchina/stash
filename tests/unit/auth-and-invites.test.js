'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const MIGRATION_PATH = path.join(
  ROOT,
  'supabase/migrations/20261225000000_auth_recovery_and_invite_revoke.sql'
);
const SCHEMA_PATH = path.join(ROOT, 'supabase/schema.sql');
const APP_JS_PATH = path.join(ROOT, 'web/app.js');

describe('Auth allowlist & invite revocation SQL contracts', () => {
  const migrationSql = fs.readFileSync(MIGRATION_PATH, 'utf8');
  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');

  test('enforce_email_allowlist() uses generic member guidance instead of hardcoded owner', () => {
    for (const sql of [migrationSql, schemaSql]) {
      expect(sql).toMatch(
        /Stash is invite-only right now\. Ask a current member to invite % from Settings\./
      );
      expect(sql).not.toMatch(/Ask Jordan/i);
    }
  });

  test('revoke_invite() is SECURITY DEFINER, scoped to auth.uid(), blocks joined users, and uses advisory lock', () => {
    for (const sql of [migrationSql, schemaSql]) {
      expect(sql).toMatch(/create or replace function public\.revoke_invite\(p_email text\)/i);
      expect(sql).toMatch(/security definer/i);
      expect(sql).toMatch(/set search_path = public/i);
      expect(sql).toMatch(/pg_advisory_xact_lock\(hashtext\('invite_friend:' \|\| v_uid::text\)\)/i);
      expect(sql).toMatch(/where email = v_email\s+and invited_by = v_uid/i);
      expect(sql).toMatch(/not exists\s*\(\s*select 1 from auth\.users/i);
      expect(sql).toMatch(/revoke all on function public\.revoke_invite\(text\) from public, anon;/i);
      expect(sql).toMatch(/grant execute on function public\.revoke_invite\(text\) to authenticated;/i);
    }
  });

  test('allowed_emails retains strict RLS with no direct client policies', () => {
    expect(schemaSql).toMatch(/alter table allowed_emails enable row level security;/i);
    expect(schemaSql).not.toMatch(/create policy .* on allowed_emails/i);
    expect(migrationSql).not.toMatch(/create policy .* on allowed_emails/i);
  });

  test('invite_friend() keeps the 3-invite cap and advisory lock in schema.sql', () => {
    expect(schemaSql).toMatch(/v_limit constant int := 3;/i);
    expect(schemaSql).toMatch(/pg_advisory_xact_lock\(hashtext\('invite_friend:' \|\| v_uid::text\)\)/i);
  });
});

describe('web/app.js auth error formatting & casing', () => {
  const appJs = fs.readFileSync(APP_JS_PATH, 'utf8');

  test('removes the first-period truncation regex from signUp()', () => {
    expect(appJs).not.toMatch(/invite-only\[\^\.\]\*/);
  });

  test('restores sentence-case button labels after signIn() and signUp()', () => {
    expect(appJs).not.toMatch(/btn\.textContent\s*=\s*['"]Sign In['"]/);
    expect(appJs).not.toMatch(/btn\.textContent\s*=\s*['"]Create Account['"]/);
    expect(appJs).toMatch(/btn\.textContent\s*=\s*['"]Sign in['"]/);
    expect(appJs).toMatch(/btn\.textContent\s*=\s*['"]Create account['"]/);
  });

  test('does not claim an invite email was sent in sendInvite()', () => {
    expect(appJs).not.toMatch(/Invite sent\./);
  });
});
