/**
 * Unit & regression tests for the pre-scrape duplicate short-circuit, X status
 * fast-path, and lightweight 5-column response projection in the save-page Edge
 * Function.
 *
 * Unlike mirrored helper tests, this suite loads the real handler from
 * supabase/functions/save-page/index.ts (stripping Deno imports and simple TS
 * type annotations so it runs under Node 20 without a bundler) against a
 * mocked Supabase client, mocked fetch, and mocked parseHTML/Readability.
 * Removing the pre-scrape short-circuit, the X fast-path, or the response
 * projection from index.ts will fail these tests immediately.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const INDEX_TS_PATH = path.join(
  __dirname, '..', '..', 'supabase', 'functions', 'save-page', 'index.ts'
);
const MIGRATION_PATH = path.join(
  __dirname, '..', '..', 'supabase', 'migrations', '20261227000000_save_page_dedup_projection.sql'
);

const PROJECTED_COLUMNS = ['id', 'url', 'title', 'site_name', 'created_at'];
const EXPECTED_PROJECTED_KEYS = [...PROJECTED_COLUMNS].sort();

// ---------------------------------------------------------------------------
// Load the real save-page handler from index.ts (Node 20 compatible)
// ---------------------------------------------------------------------------

function loadSavePageHandler({ createClient, parseHTML, Readability, reportError, fetchImpl }) {
  const raw = fs.readFileSync(INDEX_TS_PATH, 'utf8');

  // Strip top-level ESM imports and TypeScript-only annotations used in index.ts.
  const js = raw
    .replace(/^import\s+[\s\S]*?;\s*$/gm, '')
    .replace(/:\s*Promise<Record<string,\s*unknown>\s*\|\s*null>/g, '')
    .replace(/:\s*Promise<[^>]+>/g, '')
    .replace(/:\s*Record<string,\s*unknown>\s*\|\s*null/g, '')
    .replace(/:\s*Record<string,\s*unknown>/g, '')
    .replace(/\((src):\s*unknown\):\s*src is string/g, '($1)')
    .replace(/:\s*string\s*\|\s*null\s*\|\s*undefined/g, '')
    .replace(/:\s*string\s*\|\s*null/g, '')
    .replace(/:\s*(?:string|boolean|unknown|any)\b(\[\])?/g, '')
    .replace(/\s+as\s+string\s*\|\s*number\s*\|\s*Date/g, '')
    .replace(/(Deno\.env\.get\([^)]+\))!/g, '$1');

  let registeredHandler = null;
  const serve = (fn) => {
    registeredHandler = fn;
  };
  const Deno = {
    env: {
      get: (key) => ({
        SUPABASE_URL: 'https://test.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
        SUPABASE_ANON_KEY: 'anon-key',
      }[key]),
    },
  };

  const factory = new Function(
    'serve', 'createClient', 'parseHTML', 'Readability', 'reportError', 'Deno', 'fetch',
    `${js}\nreturn { SAVE_RESPONSE_COLUMNS, parseValidIsoDate, tryBumpExistingSave, scrapeNonPrefetchedArticle };`
  );
  const helpers = factory(serve, createClient, parseHTML, Readability, reportError, Deno, fetchImpl);
  if (typeof registeredHandler !== 'function') {
    throw new Error('save-page/index.ts did not register a serve() handler');
  }
  return { handler: registeredHandler, helpers };
}

// ---------------------------------------------------------------------------
// In-memory mock Supabase client mirroring stash_normalize_url,
// stash_bump_existing_save, stash_find_save_by_url, and stash_dedup_save()
// ---------------------------------------------------------------------------

function normalizeUrlForMock(raw) {
  if (!raw) return null;
  let u = String(raw).trim();
  if (!u) return null;
  u = u.replace(/#.*$/, '');
  u = u.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  u = u.replace(/^www\./i, '');
  u = u.replace(/[?&](utm_[^&=]*|fbclid|gclid)=[^&]*/gi, '');
  u = u.replace(/\?&+/, '?').replace(/^([^?]*)&/, '$1?').replace(/&&+/g, '&').replace(/[?&]+$/, '');
  u = u.replace(/\/+$/, '');
  const hostMatch = u.match(/^[^/?]*/);
  const host = hostMatch ? hostMatch[0] : '';
  return (host.toLowerCase() + u.slice(host.length)) || null;
}

function projectRow(row, columnsSpec) {
  if (!row) return row;
  if (!columnsSpec || columnsSpec.trim() === '*') {
    return { ...row };
  }
  const cols = columnsSpec.split(',').map((c) => c.trim()).filter(Boolean);
  const out = {};
  for (const col of cols) {
    out[col] = col in row ? row[col] : null;
  }
  return out;
}

function createMockSupabase(initialRows = [], { bumpError = null } = {}) {
  const rows = initialRows.map((r) => ({ ...r }));
  let nextId = rows.length + 1;
  const rpcCalls = [];
  const insertCalls = [];

  const serviceClient = {
    rpc: (name, params) => {
      const execute = async (selectedColumns = null) => {
        rpcCalls.push({ name, params, selectedColumns });

        if (name === 'stash_bump_existing_save') {
          if (bumpError) return { data: null, error: bumpError };
          const normTarget = normalizeUrlForMock(params.p_url);
          const match = rows.find(
            (r) =>
              r.user_id === params.p_user_id &&
              r.highlight == null &&
              r.url != null &&
              normalizeUrlForMock(r.url) === normTarget &&
              r.content != null &&
              String(r.content).trim().length > 0
          );
          if (!match) return { data: [], error: null };

          const nowIso = new Date().toISOString();
          const candidateCreated = params.p_created_at || nowIso;
          match.created_at =
            new Date(match.created_at).getTime() >= new Date(candidateCreated).getTime()
              ? match.created_at
              : candidateCreated;
          match.updated_at = nowIso;
          match.is_archived = false;
          // SQL RPC itself returns only the 5 metadata columns, and PostgREST
          // applies any chained .select(columns) projection on top.
          const rpcRow = projectRow(match, PROJECTED_COLUMNS.join(', '));
          return {
            data: [selectedColumns ? projectRow(rpcRow, selectedColumns) : rpcRow],
            error: null,
          };
        }

        if (name === 'stash_find_save_by_url') {
          const normTarget = normalizeUrlForMock(params.p_url);
          const match = rows.find(
            (r) =>
              r.user_id === params.p_user_id &&
              r.highlight == null &&
              r.url != null &&
              normalizeUrlForMock(r.url) === normTarget
          );
          if (!match) return { data: [], error: null };
          const rpcRow = projectRow(match, PROJECTED_COLUMNS.join(', '));
          return {
            data: [selectedColumns ? projectRow(rpcRow, selectedColumns) : rpcRow],
            error: null,
          };
        }

        throw new Error(`Unexpected RPC: ${name}`);
      };

      // Support both `await supabase.rpc(...)` and `await supabase.rpc(...).select(cols)`.
      return {
        select: (columns) => execute(columns),
        then: (resolve, reject) => execute(null).then(resolve, reject),
      };
    },

    from: (table) => {
      if (table === 'save_tokens') {
        return {
          update: () => ({
            eq: () => ({
              select: () => ({
                maybeSingle: async () => ({ data: { user_id: 'user-1' }, error: null }),
              }),
            }),
          }),
        };
      }

      if (table === 'saves') {
        return {
          insert: (saveData) => {
            const callRecord = { ...saveData, _selectedColumns: null };
            insertCalls.push(callRecord);
            return {
              select: (selectedColumns) => {
                callRecord._selectedColumns = selectedColumns || null;
                return {
                  maybeSingle: async () => {
                    // Mirror BEFORE INSERT trigger stash_dedup_save()
                    if (saveData.url != null && saveData.highlight == null) {
                      const normTarget = normalizeUrlForMock(saveData.url);
                      const existing = rows.find(
                        (r) =>
                          r.user_id === saveData.user_id &&
                          r.highlight == null &&
                          r.url != null &&
                          normalizeUrlForMock(r.url) === normTarget
                      );
                      if (existing) {
                        const nowIso = new Date().toISOString();
                        const candidateCreated = saveData.created_at || nowIso;
                        existing.created_at =
                          new Date(existing.created_at).getTime() >= new Date(candidateCreated).getTime()
                            ? existing.created_at
                            : candidateCreated;
                        existing.updated_at = nowIso;
                        existing.is_archived = false;
                        if ((saveData.content || '').length > (existing.content || '').length) {
                          existing.content = saveData.content;
                        }
                        if (!existing.title || existing.title === 'Untitled') {
                          existing.title = saveData.title || existing.title;
                        }
                        // Trigger returns NULL -> PostgREST returns empty representation
                        return { data: null, error: null };
                      }
                    }

                    const inserted = {
                      id: `save-${nextId++}`,
                      created_at: saveData.created_at || new Date().toISOString(),
                      updated_at: new Date().toISOString(),
                      is_archived: false,
                      fts: "'mock':1",
                      ...saveData,
                    };
                    rows.push(inserted);
                    return { data: projectRow(inserted, selectedColumns), error: null };
                  },
                };
              },
            };
          },
        };
      }

      throw new Error(`Unexpected table: ${table}`);
    },
  };

  const authClient = {
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }),
    },
  };

  const createClient = (_url, key) => (key === 'service-role-key' ? serviceClient : authClient);

  return { createClient, rows, rpcCalls, insertCalls };
}

function makeFakeDomParser(parseCounter) {
  const parseHTML = (html) => {
    parseCounter.count += 1;
    const titleMatch = html.match(/<title>([^<]*)<\/title>/i);
    const ogTitleMatch = html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i);
    const refreshMatch = html.match(/<meta\s+http-equiv="refresh"\s+content="([^"]*)"/i);
    const document = {
      _html: html,
      documentElement: {
        childNodes: [{ nodeType: 3, textContent: html.replace(/<[^>]+>/g, ' ').trim() }],
      },
      querySelector: (selector) => {
        if (selector === 'title' && titleMatch) return { textContent: titleMatch[1] };
        if (selector === 'meta[property="og:title"]' && ogTitleMatch) {
          return { getAttribute: () => ogTitleMatch[1] };
        }
        if (selector.includes('http-equiv="refresh"') && refreshMatch) {
          return { getAttribute: () => refreshMatch[1] };
        }
        return null;
      },
      querySelectorAll: () => [],
    };
    return { document };
  };

  class Readability {
    constructor(doc) {
      this.doc = doc;
    }
    parse() {
      const pMatch = this.doc._html.match(/<article>([\s\S]*?)<\/article>/i);
      const titleMatch = this.doc._html.match(/<title>([^<]*)<\/title>/i);
      const body = pMatch ? pMatch[1] : this.doc._html;
      return {
        title: titleMatch ? titleMatch[1] : 'Extracted Title',
        excerpt: 'Extracted excerpt',
        content: `<div id="readability-page-1">${body}</div>`,
        textContent: body.replace(/<[^>]+>/g, ' ').trim(),
      };
    }
  }

  return { parseHTML, Readability };
}

function makeRequest(body) {
  return new Request('https://test.supabase.co/functions/v1/save-page', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-jwt',
    },
    body: JSON.stringify(body),
  });
}

function expectProjectedSaveShape(save) {
  expect(save).not.toBeNull();
  expect(Object.keys(save).sort()).toEqual(EXPECTED_PROJECTED_KEYS);
  expect(save).not.toHaveProperty('content');
  expect(save).not.toHaveProperty('fts');
  expect(save).not.toHaveProperty('is_archived');
  expect(save).not.toHaveProperty('highlight');
  expect(save).not.toHaveProperty('author');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('save-page pre-scrape duplicate short-circuit, projection, and X fast-path', () => {
  test('duplicate non-highlight save with existing content performs 0 fetches, 0 parseHTML passes, and returns projected metadata', async () => {
    const mockDb = createMockSupabase([
      {
        id: 'save-existing',
        user_id: 'user-1',
        url: 'https://example.com/article',
        title: 'Existing Article',
        site_name: 'Example',
        content: 'Full scraped article body already in database.',
        fts: "'full':1 'scraped':2",
        highlight: null,
        is_archived: true,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ]);

    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      fetchedUrls.push(String(url));
      throw new Error(`Should not fetch upstream URL: ${url}`);
    };
    const parseCounter = { count: 0 };
    const { parseHTML, Readability } = makeFakeDomParser(parseCounter);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      parseHTML,
      Readability,
      reportError: async () => {},
      fetchImpl,
    });

    const res = await handler(makeRequest({
      url: 'https://www.example.com/article?utm_source=newsletter#top',
      source: 'web',
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.duplicate).toBe(true);
    expectProjectedSaveShape(body.save);
    expect(body.save.id).toBe('save-existing');
    expect(body.save.url).toBe('https://example.com/article');
    expect(body.save.title).toBe('Existing Article');
    expect(body.save.site_name).toBe('Example');
    expect(new Date(body.save.created_at).getTime()).toBeGreaterThan(
      new Date('2026-01-01T00:00:00.000Z').getTime()
    );
    // Persisted DB row was unarchived
    expect(mockDb.rows[0].is_archived).toBe(false);
    expect(fetchedUrls).toHaveLength(0);
    expect(parseCounter.count).toBe(0);
    expect(mockDb.insertCalls).toHaveLength(0);
    expect(mockDb.rpcCalls).toEqual([
      {
        name: 'stash_bump_existing_save',
        params: {
          p_user_id: 'user-1',
          p_url: 'https://www.example.com/article?utm_source=newsletter#top',
          p_created_at: null,
        },
        selectedColumns: 'id, url, title, site_name, created_at',
      },
    ]);
  });

  test('duplicate URL with non-null highlight bypasses stash_bump_existing_save, inserts a new row, and returns projected metadata', async () => {
    const mockDb = createMockSupabase([
      {
        id: 'save-existing',
        user_id: 'user-1',
        url: 'https://example.com/article',
        title: 'Existing Article',
        site_name: 'Example',
        content: 'Full article body.',
        highlight: null,
        is_archived: false,
        created_at: '2026-06-01T00:00:00.000Z',
      },
    ]);

    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      fetchedUrls.push(String(url));
      return new Response(
        '<html><head><title>Article Title</title></head><body><article><p>Article text.</p></article></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } }
      );
    };
    const parseCounter = { count: 0 };
    const { parseHTML, Readability } = makeFakeDomParser(parseCounter);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      parseHTML,
      Readability,
      reportError: async () => {},
      fetchImpl,
    });

    const res = await handler(makeRequest({
      url: 'https://example.com/article',
      highlight: 'A memorable quote',
      source: 'web',
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.duplicate).toBe(false);
    expectProjectedSaveShape(body.save);
    expect(mockDb.rpcCalls).toHaveLength(0);
    expect(fetchedUrls).toEqual(['https://example.com/article']);
    expect(mockDb.rows).toHaveLength(2);
    const insertedRow = mockDb.rows.find((r) => r.id === body.save.id);
    expect(insertedRow.highlight).toBe('A memorable quote');
  });

  test('duplicate URL with null or blank content bypasses short-circuit, scrapes, backfills via trigger, and returns projected metadata', async () => {
    const mockDb = createMockSupabase([
      {
        id: 'save-link-only',
        user_id: 'user-1',
        url: 'https://example.com/was-blocked',
        title: 'Untitled',
        site_name: 'example.com',
        content: '   ',
        highlight: null,
        is_archived: true,
        created_at: '2026-05-01T00:00:00.000Z',
      },
    ]);

    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      fetchedUrls.push(String(url));
      return new Response(
        '<html><head><title>Backfilled Title</title></head><body><article><p>Backfilled article text.</p></article></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } }
      );
    };
    const parseCounter = { count: 0 };
    const { parseHTML, Readability } = makeFakeDomParser(parseCounter);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      parseHTML,
      Readability,
      reportError: async () => {},
      fetchImpl,
    });

    const res = await handler(makeRequest({
      url: 'https://example.com/was-blocked',
      source: 'mobile-web',
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.duplicate).toBe(true);
    expectProjectedSaveShape(body.save);
    expect(body.save.id).toBe('save-link-only');
    expect(body.save.title).toBe('Backfilled Title');
    // Persisted DB row was backfilled and unarchived
    expect(mockDb.rows[0].content).toContain('Backfilled article text.');
    expect(mockDb.rows[0].is_archived).toBe(false);
    expect(fetchedUrls).toEqual(['https://example.com/was-blocked']);
    expect(mockDb.insertCalls).toHaveLength(1);
    expect(mockDb.rpcCalls.map((c) => c.name)).toEqual([
      'stash_bump_existing_save',
      'stash_find_save_by_url',
    ]);
    expect(mockDb.rpcCalls[1].selectedColumns).toBe('id, url, title, site_name, created_at');
  });

  test('older created_at on duplicate save preserves newer existing.created_at and unarchives', async () => {
    const newerDate = '2026-09-15T12:00:00.000Z';
    const olderDate = '2024-03-01T08:00:00.000Z';

    const mockDb = createMockSupabase([
      {
        id: 'save-newer',
        user_id: 'user-1',
        url: 'https://example.com/imported',
        title: 'Already Saved',
        site_name: 'Example',
        content: 'Existing body text',
        highlight: null,
        is_archived: true,
        created_at: newerDate,
      },
    ]);

    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      fetchedUrls.push(String(url));
      throw new Error('Should not fetch');
    };
    const parseCounter = { count: 0 };
    const { parseHTML, Readability } = makeFakeDomParser(parseCounter);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      parseHTML,
      Readability,
      reportError: async () => {},
      fetchImpl,
    });

    const res = await handler(makeRequest({
      url: 'https://example.com/imported',
      created_at: olderDate,
      source: 'csv-import',
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicate).toBe(true);
    expectProjectedSaveShape(body.save);
    expect(body.save.created_at).toBe(newerDate);
    expect(mockDb.rows[0].is_archived).toBe(false);
    expect(fetchedUrls).toHaveLength(0);
    expect(mockDb.rpcCalls[0].params.p_created_at).toBe(olderDate);
  });

  test('new public X status URL calls cdn.syndication.twimg.com directly with 0 x.com fetches and 0 parseHTML passes', async () => {
    const mockDb = createMockSupabase([]);
    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (u.startsWith('https://cdn.syndication.twimg.com/tweet-result')) {
        return new Response(JSON.stringify({
          text: 'Hello from a public X post!',
          created_at: '2026-08-01T14:02:00.000Z',
          user: {
            name: 'Jane Dev',
            screen_name: 'janedev',
            profile_image_url_https: 'https://pbs.twimg.com/avatar.jpg',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected origin fetch for X status URL: ${u}`);
    };
    const parseCounter = { count: 0 };
    const { parseHTML, Readability } = makeFakeDomParser(parseCounter);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      parseHTML,
      Readability,
      reportError: async () => {},
      fetchImpl,
    });

    const res = await handler(makeRequest({
      url: 'https://x.com/janedev/status/1234567890123456789',
      source: 'mobile-web',
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.duplicate).toBe(false);
    expectProjectedSaveShape(body.save);
    expect(body.save.site_name).toBe('X');
    // Verify persisted DB row has full X post body and author
    expect(mockDb.rows).toHaveLength(1);
    expect(mockDb.rows[0].content).toBe('Hello from a public X post!');
    expect(mockDb.rows[0].site_name).toBe('X');
    expect(mockDb.rows[0].author).toBe('Jane Dev');
    expect(fetchedUrls).toEqual([
      'https://cdn.syndication.twimg.com/tweet-result?id=1234567890123456789&lang=en&token=1234567890123456789',
    ]);
    expect(parseCounter.count).toBe(0);
  });

  test('X status URL falls back to fetchArticleHtml + metadata when fetchXPost returns null, clearing content and setting site_name to X', async () => {
    const mockDb = createMockSupabase([]);
    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (u.startsWith('https://cdn.syndication.twimg.com/tweet-result')) {
        return new Response('<html>Not found</html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u.startsWith('https://x.com/')) {
        return new Response(
          '<html><head><title>Jane on X</title><meta property="og:title" content="Jane on X"></head><body><article><p>Log in or sign up for X</p></article></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };
    const parseCounter = { count: 0 };
    const { parseHTML, Readability } = makeFakeDomParser(parseCounter);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      parseHTML,
      Readability,
      reportError: async () => {},
      fetchImpl,
    });

    const res = await handler(makeRequest({
      url: 'https://x.com/janedev/status/999999',
      source: 'mobile-web',
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expectProjectedSaveShape(body.save);
    expect(body.save.site_name).toBe('X');
    expect(body.save.title).toBe('Jane on X');
    // Verify persisted DB row cleared login-wall content
    expect(mockDb.rows).toHaveLength(1);
    expect(mockDb.rows[0].content).toBeNull();
    expect(mockDb.rows[0].site_name).toBe('X');
    // Syndication endpoint called once (not retried after fallback), then x.com metadata fetch
    expect(fetchedUrls).toEqual([
      'https://cdn.syndication.twimg.com/tweet-result?id=999999&lang=en&token=999999',
      'https://x.com/janedev/status/999999',
    ]);
  });

  test('100-row CSV re-import simulation with 80 duplicates runs exactly 20 upstream scrapes', async () => {
    const existingRows = Array.from({ length: 80 }, (_, i) => ({
      id: `existing-${i}`,
      user_id: 'user-1',
      url: `https://example.com/article-${i}`,
      title: `Article ${i}`,
      site_name: 'Example',
      content: `Already scraped content for article ${i}`,
      highlight: null,
      is_archived: false,
      created_at: '2026-06-01T00:00:00.000Z',
    }));
    const mockDb = createMockSupabase(existingRows);

    let upstreamFetchCount = 0;
    const fetchImpl = async (url) => {
      upstreamFetchCount += 1;
      return new Response(
        `<html><head><title>New ${url}</title></head><body><article><p>Body for ${url}</p></article></body></html>`,
        { status: 200, headers: { 'content-type': 'text/html' } }
      );
    };
    const parseCounter = { count: 0 };
    const { parseHTML, Readability } = makeFakeDomParser(parseCounter);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      parseHTML,
      Readability,
      reportError: async () => {},
      fetchImpl,
    });

    let duplicateCount = 0;
    let createdCount = 0;
    for (let i = 0; i < 100; i++) {
      const res = await handler(makeRequest({
        url: `https://example.com/article-${i}`,
        created_at: '2025-01-01T00:00:00.000Z',
        source: 'csv-import',
      }));
      const body = await res.json();
      expectProjectedSaveShape(body.save);
      if (body.duplicate) duplicateCount += 1;
      else createdCount += 1;
    }

    expect(duplicateCount).toBe(80);
    expect(createdCount).toBe(20);
    expect(upstreamFetchCount).toBe(20);
    // 2 parseHTML passes per scraped article (20 * 2 = 40), 0 for the 80 duplicates
    expect(parseCounter.count).toBe(40);
  });

  test('t.co redirect wrapper resolving to an X status URL still fetches the X post', async () => {
    const mockDb = createMockSupabase([]);
    const fetchedUrls = [];
    const fetchImpl = async (url) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (u === 'https://t.co/abc123') {
        return new Response(
          '<html><head><meta http-equiv="refresh" content="0; url=https://x.com/janedev/status/555"></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      if (u === 'https://x.com/janedev/status/555') {
        return new Response(
          '<html><head><title>X</title></head><body><article><p>Log in to X</p></article></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      if (u.startsWith('https://cdn.syndication.twimg.com/tweet-result?id=555')) {
        return new Response(JSON.stringify({
          text: 'Redirected X post body.',
          user: { name: 'Jane Dev', screen_name: 'janedev' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };
    const parseCounter = { count: 0 };
    const { parseHTML, Readability } = makeFakeDomParser(parseCounter);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      parseHTML,
      Readability,
      reportError: async () => {},
      fetchImpl,
    });

    const res = await handler(makeRequest({
      url: 'https://t.co/abc123',
      source: 'mobile-web',
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expectProjectedSaveShape(body.save);
    expect(body.save.url).toBe('https://x.com/janedev/status/555');
    expect(body.save.site_name).toBe('X');
    // Verify persisted DB row has the redirected X post body
    expect(mockDb.rows).toHaveLength(1);
    expect(mockDb.rows[0].content).toBe('Redirected X post body.');
    expect(mockDb.rows[0].author).toBe('Jane Dev');
    expect(fetchedUrls).toContain('https://cdn.syndication.twimg.com/tweet-result?id=555&lang=en&token=555');
  });

  test('invalid created_at passes null to stash_bump_existing_save', async () => {
    const mockDb = createMockSupabase([
      {
        id: 'save-existing',
        user_id: 'user-1',
        url: 'https://example.com/bad-date',
        title: 'Existing',
        site_name: 'Example',
        content: 'Existing body',
        highlight: null,
        is_archived: true,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      ...makeFakeDomParser({ count: 0 }),
      reportError: async () => {},
      fetchImpl: async () => { throw new Error('Should not fetch'); },
    });

    const res = await handler(makeRequest({
      url: 'https://example.com/bad-date',
      created_at: 'not-a-valid-date',
      source: 'csv-import',
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicate).toBe(true);
    expectProjectedSaveShape(body.save);
    expect(mockDb.rows[0].is_archived).toBe(false);
    expect(mockDb.rpcCalls[0].params.p_created_at).toBeNull();
  });

  test('prefetched save bypasses stash_bump_existing_save so richer client content can backfill', async () => {
    const mockDb = createMockSupabase([
      {
        id: 'save-short',
        user_id: 'user-1',
        url: 'https://example.com/paywalled',
        title: 'Paywalled',
        site_name: 'Example',
        content: 'Short preview',
        highlight: null,
        is_archived: false,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]);

    const { handler } = loadSavePageHandler({
      createClient: mockDb.createClient,
      ...makeFakeDomParser({ count: 0 }),
      reportError: async () => {},
      fetchImpl: async () => { throw new Error('Should not fetch'); },
    });

    const res = await handler(makeRequest({
      url: 'https://example.com/paywalled',
      source: 'extension',
      prefetched: {
        title: 'Paywalled',
        content: 'Much longer full paywalled article content extracted in the browser.',
      },
    }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicate).toBe(true);
    expectProjectedSaveShape(body.save);
    expect(body.save.id).toBe('save-short');
    // Verify persisted DB row received the richer prefetched content
    expect(mockDb.rows[0].content).toBe(
      'Much longer full paywalled article content extracted in the browser.'
    );
    expect(mockDb.rpcCalls.map((c) => c.name)).toEqual(['stash_find_save_by_url']);
    expect(mockDb.rpcCalls[0].selectedColumns).toBe('id, url, title, site_name, created_at');
  });

  test('RPC error in stash_bump_existing_save degrades gracefully to normal scrape + trigger dedup', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const mockDb = createMockSupabase([], { bumpError: { message: 'function not found' } });
      const fetchedUrls = [];
      const fetchImpl = async (url) => {
        fetchedUrls.push(String(url));
        return new Response(
          '<html><head><title>Fresh Article</title></head><body><article><p>Fresh body.</p></article></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      };
      const parseCounter = { count: 0 };
      const { parseHTML, Readability } = makeFakeDomParser(parseCounter);

      const { handler } = loadSavePageHandler({
        createClient: mockDb.createClient,
        parseHTML,
        Readability,
        reportError: async () => {},
        fetchImpl,
      });

      const res = await handler(makeRequest({
        url: 'https://example.com/fresh',
        source: 'web',
      }));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.duplicate).toBe(false);
      expectProjectedSaveShape(body.save);
      expect(fetchedUrls).toEqual(['https://example.com/fresh']);
      expect(mockDb.insertCalls[0]._selectedColumns).toBe('id, url, title, site_name, created_at');
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

describe('consolidated save-page dedup & projection migration SQL', () => {
  const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');

  test('recreates stash_find_save_by_url returning the 5 lightweight metadata columns with anon/authenticated grants', () => {
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.stash_find_save_by_url(uuid, text);');
    expect(sql).toMatch(
      /CREATE FUNCTION public\.stash_find_save_by_url\s*\(\s*p_user_id uuid,\s*p_url text\s*\)\s*RETURNS TABLE\s*\(\s*id uuid,\s*url text,\s*title text,\s*site_name text,\s*created_at timestamptz\s*\)/
    );
    expect(sql).toContain('SELECT id, url, title, site_name, created_at');
    expect(sql).toContain('STABLE');
    expect(sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.stash_find_save_by_url(uuid, text) TO anon, authenticated;'
    );
  });

  test('defines stash_bump_existing_save returning the 5 lightweight metadata columns with index predicate, content guard, and atomic update', () => {
    expect(sql).toContain(
      'DROP FUNCTION IF EXISTS public.stash_bump_existing_save(uuid, text, timestamptz);'
    );
    expect(sql).toMatch(
      /CREATE FUNCTION public\.stash_bump_existing_save\s*\(\s*p_user_id uuid,\s*p_url text,\s*p_created_at timestamptz DEFAULT NULL\s*\)\s*RETURNS TABLE\s*\(\s*id uuid,\s*url text,\s*title text,\s*site_name text,\s*created_at timestamptz\s*\)/
    );
    expect(sql).toContain('SET search_path = public, pg_temp');
    expect(sql).toContain('GREATEST(created_at, coalesce(p_created_at, now()))');
    expect(sql).toContain('updated_at  = now()');
    expect(sql).toContain('is_archived = false');
    expect(sql).toContain('user_id = p_user_id');
    expect(sql).toContain('highlight IS NULL');
    expect(sql).toContain('url IS NOT NULL');
    expect(sql).toContain('stash_normalize_url(url) = stash_normalize_url(p_url)');
    expect(sql).toContain('content IS NOT NULL');
    expect(sql).toContain('length(btrim(content)) > 0');
    expect(sql).toContain('RETURNING id, url, title, site_name, created_at;');
  });

  test('never uses RETURNS SETOF saves, SELECT *, or RETURNING * in executable SQL', () => {
    const sqlWithoutComments = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(sqlWithoutComments).not.toMatch(/\bRETURNS\s+SETOF\s+saves\b/i);
    expect(sqlWithoutComments).not.toMatch(/\bSELECT\s+\*/i);
    expect(sqlWithoutComments).not.toMatch(/\bRETURNING\s+\*/i);
  });

  test('restricts stash_bump_existing_save execution to service_role only', () => {
    expect(sql).toContain(
      'REVOKE ALL ON FUNCTION public.stash_bump_existing_save(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;'
    );
    expect(sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.stash_bump_existing_save(uuid, text, timestamptz) TO service_role;'
    );
  });
});
