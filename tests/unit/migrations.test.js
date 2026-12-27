/**
 * Guard tests for Supabase migration filenames under supabase/migrations/.
 *
 * Supabase keys `supabase_migrations.schema_migrations` by the leading numeric
 * prefix alone (`^(\d+)_`). Two migration files sharing the same numeric prefix
 * cause `supabase db push` to fail or skip migrations when merged.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', 'supabase', 'migrations');
const PREFIX_RE = /^(\d+)_/;

function validateMigrationFilenames(filenames) {
  const missingPrefix = [];
  const byPrefix = new Map();

  for (const filename of filenames) {
    const match = PREFIX_RE.exec(filename);
    if (!match) {
      missingPrefix.push(filename);
      continue;
    }
    const prefix = match[1];
    if (!byPrefix.has(prefix)) {
      byPrefix.set(prefix, []);
    }
    byPrefix.get(prefix).push(filename);
  }

  const duplicates = [];
  for (const [prefix, files] of byPrefix.entries()) {
    if (files.length > 1) {
      duplicates.push({ prefix, files });
    }
  }

  return { missingPrefix, duplicates };
}

function listMigrationSqlFiles(dir = MIGRATIONS_DIR) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
}

describe('supabase/migrations/ prefix uniqueness guard', () => {
  test('every .sql migration file has a leading numeric prefix and no two files share a prefix', () => {
    const files = listMigrationSqlFiles();
    expect(files.length).toBeGreaterThan(0);

    const { missingPrefix, duplicates } = validateMigrationFilenames(files);

    expect(missingPrefix).toEqual([]);
    expect(duplicates).toEqual([]);
  });

  test('validator rejects filenames without a leading numeric prefix', () => {
    const { missingPrefix, duplicates } = validateMigrationFilenames([
      '20260906_podcast_generation_requests.sql',
      'no_prefix_migration.sql',
      '20261225a_invalid_prefix.sql',
    ]);

    expect(missingPrefix).toEqual([
      'no_prefix_migration.sql',
      '20261225a_invalid_prefix.sql',
    ]);
    expect(duplicates).toEqual([]);
  });

  test('validator detects colliding numeric prefixes across different filenames', () => {
    const { missingPrefix, duplicates } = validateMigrationFilenames([
      '20261225000000_project_stash_find_save_by_url.sql',
      '20261225000000_bump_existing_save_rpc.sql',
      '20261225000000_auth_recovery_and_invite_revoke.sql',
    ]);

    expect(missingPrefix).toEqual([]);
    expect(duplicates).toEqual([
      {
        prefix: '20261225000000',
        files: [
          '20261225000000_project_stash_find_save_by_url.sql',
          '20261225000000_bump_existing_save_rpc.sql',
          '20261225000000_auth_recovery_and_invite_revoke.sql',
        ],
      },
    ]);
  });

  test('validator accepts historical 8-digit prefixes alongside 14-digit sequential prefixes', () => {
    const { missingPrefix, duplicates } = validateMigrationFilenames([
      '20260906_podcast_generation_requests.sql',
      '20260906040000_save_tokens.sql',
      '20261225000000_project_stash_find_save_by_url.sql',
      '20261225010000_bump_existing_save_rpc.sql',
      '20261225020000_auth_recovery_and_invite_revoke.sql',
    ]);

    expect(missingPrefix).toEqual([]);
    expect(duplicates).toEqual([]);
  });
});
