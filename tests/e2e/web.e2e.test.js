/**
 * E2E test for the Stash web app using Puppeteer.
 *
 * Loads web/index.html directly as a file:// URL in headless Chrome.
 * Injects a mock Supabase client before the page scripts run, so the
 * app initialises without real credentials or network access.
 */

'use strict';

const puppeteer = require('puppeteer');
const path = require('path');

let browser;
let page;

const INDEX_URL = `file://${path.resolve(__dirname, '../../web/index.html')}`;

beforeAll(async () => {
  browser = await puppeteer.launch({
    headless: true,
    executablePath: puppeteer.executablePath(),
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--allow-file-access-from-files',
    ],
  });
  page = await browser.newPage();

  // Block all CDN/network requests — the app loads libs from cdn.jsdelivr.net
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    // Abort CDN requests; we inject the mock ourselves below
    if (url.startsWith('http://') || url.startsWith('https://')) {
      req.abort();
    } else {
      req.continue();
    }
  });

  // Inject mock globals BEFORE each page load so app.js / config.js can find them
  await page.evaluateOnNewDocument(() => {
    // Mock Supabase client
    window.supabase = {
      createClient: () => ({
        auth: {
          getSession: async () => ({ data: { session: null }, error: null }),
          onAuthStateChange: (cb) => {
            cb('SIGNED_OUT', null);
            return { data: { subscription: { unsubscribe: () => {} } } };
          },
          signInWithPassword: async () => ({
            data: {},
            error: { message: 'Invalid credentials' },
          }),
        },
        from: () => ({
          select: () => ({
            order: () => ({
              limit: async () => ({ data: [], error: null }),
            }),
            eq: () => ({
              single: async () => ({ data: null, error: null }),
            }),
          }),
          insert: async () => ({ data: [{ id: 'new-1' }], error: null }),
          update: () => ({
            eq: () => ({ execute: async () => ({}) }),
          }),
        }),
        storage: {
          from: () => ({
            upload: async () => ({ data: {}, error: null }),
            getPublicUrl: () => ({ data: { publicUrl: 'https://cdn.example.com/file' } }),
          }),
        },
      }),
    };

    // Mock config values the app reads at startup
    window.SUPABASE_URL = 'https://fake.supabase.co';
    window.SUPABASE_ANON_KEY = 'fake-anon-key';

    // Silence any console errors from missing features
    window.addEventListener = (...args) => {
      if (args[0] === 'beforeinstallprompt') return;
      EventTarget.prototype.addEventListener.apply(window, args);
    };
  });
});

afterAll(async () => {
  if (browser) await browser.close();
});

describe('Stash Web App — Auth Screen', () => {
  beforeEach(async () => {
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    // Give scripts a moment to execute
    await new Promise((r) => setTimeout(r, 500));
  });

  test('page title is "Stash"', async () => {
    const title = await page.title();
    expect(title).toBe('Stash');
  });

  test('auth screen element exists in DOM', async () => {
    const authScreen = await page.$('#auth-screen');
    expect(authScreen).not.toBeNull();
  });

  test('sign-in button exists', async () => {
    const signInBtn = await page.$('#signin-btn');
    expect(signInBtn).not.toBeNull();
  });

  test('email and password inputs are present', async () => {
    const email = await page.$('#email');
    const password = await page.$('#password');
    expect(email).not.toBeNull();
    expect(password).not.toBeNull();
  });

  test('main app screen exists in DOM', async () => {
    const mainScreen = await page.$('#main-screen');
    expect(mainScreen).not.toBeNull();
  });

  test('viewport and apple status bar meta tags configure edge-to-edge PWA', async () => {
    const viewport = await page.$eval('meta[name="viewport"]', (el) => el.getAttribute('content'));
    expect(viewport).toContain('viewport-fit=cover');

    const statusBarStyle = await page.$eval(
      'meta[name="apple-mobile-web-app-status-bar-style"]',
      (el) => el.getAttribute('content')
    );
    expect(statusBarStyle).toBe('black-translucent');
  });

  test('main-header renders with base padding on iPad viewport', async () => {
    // iPad Air portrait width is 820px
    await page.setViewport({ width: 820, height: 1180 });
    const headerPaddingTop = await page.$eval('.main-header', (el) => {
      return window.getComputedStyle(el).paddingTop;
    });
    // In headless browser where safe-area-inset-top is 0px, calc(12px + 0px) resolves to 12px
    expect(headerPaddingTop).toBe('12px');
  });
});

describe('Stash Web App — reading display options on a phone viewport', () => {
  beforeEach(async () => {
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 500));
    await page.evaluate(() => {
      document.getElementById('auth-screen').classList.add('hidden');
      document.getElementById('main-screen').classList.remove('hidden');
      document.getElementById('reading-body').innerHTML = '<p>body</p>'.repeat(20);
      const pane = document.getElementById('reading-pane');
      pane.classList.remove('hidden');
      pane.classList.add('open');
    });
    await page.click('#reading-style-btn');
  });

  afterAll(async () => {
    await page.setViewport({ width: 800, height: 600, isMobile: false, hasTouch: false });
  });

  test('popover stays within the viewport', async () => {
    const { left, right, width } = await page.evaluate(() => {
      const r = document.getElementById('reading-style-popover').getBoundingClientRect();
      return { left: r.left, right: r.right, width: window.innerWidth };
    });
    expect(left).toBeGreaterThanOrEqual(0);
    expect(right).toBeLessThanOrEqual(width);
  });

  test('choosing a theme applies it app-wide without dismissing the popover', async () => {
    await page.click('#reading-theme-segmented [data-theme-choice="sepia"]');
    const hidden = await page.$eval('#reading-style-popover', (e) => e.classList.contains('hidden'));
    const attr = await page.$eval('html', (e) => e.getAttribute('data-theme'));
    expect(hidden).toBe(false);
    expect(attr).toBe('sepia');
  });

  test('the backdrop dismisses the popover', async () => {
    await page.mouse.click(195, 120);
    const hidden = await page.$eval('#reading-style-popover', (e) => e.classList.contains('hidden'));
    expect(hidden).toBe(true);
  });
});

describe('Stash Web App — reading Theme control and app-wide Settings toggle stay in sync', () => {
  beforeEach(async () => {
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    // localStorage persists across goto() on the same origin, so each test
    // would otherwise inherit the previous test's theme/font choice.
    await page.evaluate(() => localStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 500));
    await page.evaluate(() => {
      document.getElementById('auth-screen').classList.add('hidden');
      document.getElementById('main-screen').classList.remove('hidden');
      document.getElementById('reading-body').innerHTML = '<p>body</p>'.repeat(20);
      const pane = document.getElementById('reading-pane');
      pane.classList.remove('hidden');
      pane.classList.add('open');
    });
    await page.click('#reading-style-btn');
  });

  afterAll(async () => {
    await page.setViewport({ width: 800, height: 600, isMobile: false, hasTouch: false });
  });

  test('clicking a reading Theme option checks only that option', async () => {
    await page.click('#reading-theme-segmented [data-theme-choice="dark"]');
    const checked = await page.$$eval(
      '#reading-theme-segmented .theme-segment-btn[aria-checked="true"]',
      (els) => els.map((e) => e.dataset.themeChoice)
    );
    expect(checked).toEqual(['dark']);
  });

  test('clicking a reading Theme option does not check every font option', async () => {
    await page.click('#reading-theme-segmented [data-theme-choice="sepia"]');
    const checked = await page.$$eval(
      '#reading-font-family-segmented .theme-segment-btn[aria-checked="true"]',
      (els) => els.map((e) => e.dataset.readingFontChoice)
    );
    expect(checked).toEqual(['sans']);
  });

  test('clicking a font option does not check every Theme option', async () => {
    await page.click('#reading-font-family-segmented [data-reading-font-choice="serif"]');
    const checked = await page.$$eval(
      '#reading-theme-segmented .theme-segment-btn[aria-checked="true"]',
      (els) => els.map((e) => e.dataset.themeChoice)
    );
    expect(checked).toEqual(['auto']);
  });

  test('picking a theme from the reading popover also checks it in Settings', async () => {
    await page.click('#reading-theme-segmented [data-theme-choice="dark"]');
    const checked = await page.$$eval(
      '#theme-segmented .theme-segment-btn[aria-checked="true"]',
      (els) => els.map((e) => e.dataset.themeChoice)
    );
    expect(checked).toEqual(['dark']);
  });

  test('picking a theme from the reading popover applies app-wide, outside the reading pane too', async () => {
    await page.click('#reading-theme-segmented [data-theme-choice="sepia"]');
    const attr = await page.$eval('html', (e) => e.getAttribute('data-theme'));
    expect(attr).toBe('sepia');
  });

  test('picking a font from the reading popover does not touch the app-wide theme', async () => {
    await page.click('#reading-font-family-segmented [data-reading-font-choice="serif"]');
    const checked = await page.$$eval(
      '#theme-segmented .theme-segment-btn[aria-checked="true"]',
      (els) => els.map((e) => e.dataset.themeChoice)
    );
    expect(checked).toEqual(['auto']);
  });
});

describe('Stash Web App — Invite Friends', () => {
  beforeEach(async () => {
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 500));
    await page.evaluate(() => {
      document.getElementById('auth-screen').classList.add('hidden');
      document.getElementById('main-screen').classList.remove('hidden');
      // Fake of the my_invites()/invite_friend() database functions, with the
      // same cap and error codes as supabase/migrations/*_friend_invites.sql.
      const invites = [{ email: 'already@example.com', joined: true }];
      const state = () => ({ limit: 3, remaining: 3 - invites.length, invites: [...invites] });
      window.stashApp.supabase.rpc = async (fn, args) => {
        if (fn === 'my_invites') return { data: state(), error: null };
        const email = args.p_email.trim().toLowerCase();
        if (invites.some((i) => i.email === email)) {
          return { data: null, error: { code: '23505', message: 'That email can already sign in to Stash.' } };
        }
        if (invites.length >= 3) {
          return { data: null, error: { code: '54000', message: "You've used all 3 of your invites." } };
        }
        invites.push({ email, joined: false });
        return { data: state(), error: null };
      };
      window.stashApp.setView('settings');
    });
    await page.click('#invite-settings-btn');
    await page.waitForFunction(() => document.getElementById('invite-remaining').textContent.includes('left'));
  });

  const invite = async (email) => {
    await page.$eval('#invite-email', (el, v) => { el.value = v; }, email);
    await page.click('#invite-submit-btn');
    await new Promise((r) => setTimeout(r, 100));
  };

  test('opens from Settings and shows the invites left and past invites', async () => {
    expect(await page.$eval('#invite-modal', (e) => e.classList.contains('hidden'))).toBe(false);
    expect(await page.$eval('#invite-remaining', (e) => e.textContent)).toBe('2 of 3 invites left.');
    expect(await page.$$eval('.invite-item', (els) => els.map((e) => e.textContent)))
      .toEqual(['already@example.comJoined']);
  });

  test('adding an email lists it and counts down', async () => {
    await invite('Friend@Example.com');
    expect(await page.$eval('#invite-remaining', (e) => e.textContent)).toBe('1 of 3 invites left.');
    expect(await page.$eval('#invite-status', (e) => e.className)).toContain('success');
    expect(await page.$eval('#invite-email', (e) => e.value)).toBe('');
    expect(await page.$$eval('.invite-item-email', (els) => els.map((e) => e.textContent)))
      .toContain('friend@example.com');
  });

  test('an invalid email is refused before it reaches the server', async () => {
    await invite('not-an-email');
    expect(await page.$eval('#invite-status', (e) => e.textContent)).toMatch(/doesn't look like an email/);
    expect(await page.$eval('#invite-remaining', (e) => e.textContent)).toBe('2 of 3 invites left.');
  });

  test('shows the server message for an email that is already listed', async () => {
    await invite('already@example.com');
    expect(await page.$eval('#invite-status', (e) => e.textContent)).toBe('That email can already sign in to Stash.');
  });

  test('disables the form once all 3 invites are used', async () => {
    await invite('one@example.com');
    await invite('two@example.com');
    expect(await page.$eval('#invite-remaining', (e) => e.textContent)).toBe("You've used all 3 of your invites.");
    expect(await page.$eval('#invite-submit-btn', (e) => e.disabled)).toBe(true);
    expect(await page.$eval('#invite-email', (e) => e.disabled)).toBe(true);
  });

  test('shows allowlist copy, copies invite link, and revokes pending invites to restore quota', async () => {
    // Extend mock RPC to support revoke_invite and capture clipboard writes.
    await page.evaluate(() => {
      const invites = [{ email: 'already@example.com', joined: true }];
      const state = () => ({ limit: 3, remaining: 3 - invites.length, invites: [...invites] });
      window.__copiedText = null;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (txt) => { window.__copiedText = txt; },
        },
      });
      window.stashApp.supabase.rpc = async (fn, args) => {
        if (fn === 'my_invites') return { data: state(), error: null };
        const email = args.p_email.trim().toLowerCase();
        if (fn === 'invite_friend') {
          invites.push({ email, joined: false });
          return { data: state(), error: null };
        }
        if (fn === 'revoke_invite') {
          const idx = invites.findIndex((i) => i.email === email && !i.joined);
          if (idx === -1) return { data: null, error: { code: 'P0002', message: 'Invite not found.' } };
          invites.splice(idx, 1);
          return { data: state(), error: null };
        }
        return { data: null, error: { message: 'Unknown rpc' } };
      };
    });

    await invite('typo@example.com');
    const statusText = await page.$eval('#invite-status', (e) => e.textContent);
    expect(statusText).toContain('allowlist');
    expect(statusText).not.toContain('Invite sent');

    // Copy invite link button is shown and copies ?invite=typo%40example.com
    expect(await page.$eval('#invite-copy-bar', (e) => e.classList.contains('hidden'))).toBe(false);
    await page.click('#invite-copy-btn');
    await new Promise((r) => setTimeout(r, 50));
    const copied = await page.evaluate(() => window.__copiedText);
    expect(copied).toContain('?invite=typo%40example.com');

    // Pending row has Copy link and Revoke buttons; joined row does not
    const revokeBtns = await page.$$('.invite-revoke-btn');
    expect(revokeBtns.length).toBe(1);

    // Revoking restores quota from 1 left back to 2 left
    await page.click('.invite-revoke-btn');
    await new Promise((r) => setTimeout(r, 100));
    expect(await page.$eval('#invite-remaining', (e) => e.textContent)).toBe('2 of 3 invites left.');
    expect(await page.$$eval('.invite-item-email', (els) => els.map((e) => e.textContent)))
      .toEqual(['already@example.com']);
  });
});

describe('Stash Web App — Auth recovery, OAuth errors, and invite prefill', () => {
  test('shows invite-only notice and Forgot password? without overflowing card on desktop and mobile', async () => {
    for (const vp of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewport(vp);
      await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await new Promise((r) => setTimeout(r, 300));

      const note = await page.$eval('.auth-invite-note', (e) => e.textContent);
      expect(note).toContain('Invite-only');
      expect(await page.$('#forgot-password-btn')).not.toBeNull();

      const overflow = await page.evaluate(() => {
        const card = document.querySelector('.auth-container');
        const rect = card.getBoundingClientRect();
        return {
          horizontalOverflow: card.scrollWidth > card.clientWidth + 1,
          fitsViewportWidth: rect.left >= 0 && rect.right <= window.innerWidth + 1,
        };
      });
      expect(overflow.horizontalOverflow).toBe(false);
      expect(overflow.fitsViewportWidth).toBe(true);
    }
    await page.setViewport({ width: 800, height: 600 });
  });

  test('parses OAuth error from URL hash, renders role=alert banner, and cleans URL', async () => {
    const errUrl = `${INDEX_URL}#error=server_error&error_description=${encodeURIComponent(
      'Database error saving new user: Stash is invite-only right now. Ask a current member to invite alex@example.com from Settings.'
    )}`;
    await page.goto('about:blank');
    await page.goto(errUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 400));

    const alertInfo = await page.$eval('#auth-alert', (el) => ({
      hidden: el.classList.contains('hidden'),
      role: el.getAttribute('role'),
      text: el.textContent,
    }));
    expect(alertInfo.hidden).toBe(false);
    expect(alertInfo.role).toBe('alert');
    expect(alertInfo.text).toBe(
      'Stash is invite-only right now. Ask a current member to invite alex@example.com from Settings.'
    );
    const remainingHash = await page.evaluate(() => window.location.hash);
    expect(remainingHash).toBe('');
  });

  test('parses OAuth error from URL search while preserving ?invite= prefill', async () => {
    const errUrl = `${INDEX_URL}?invite=${encodeURIComponent('alex@example.com')}&error=access_denied&error_description=${encodeURIComponent(
      'Stash is invite-only right now. Ask a current member to invite alex@example.com from Settings.'
    )}`;
    await page.goto('about:blank');
    await page.goto(errUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 400));

    expect(await page.$eval('#auth-alert', (el) => el.classList.contains('hidden'))).toBe(false);
    expect(await page.$eval('#email', (el) => el.value)).toBe('alex@example.com');
    const search = await page.evaluate(() => window.location.search);
    expect(search).not.toContain('error=');
    expect(search).not.toContain('error_description=');
    expect(search).toContain('invite=alex%40example.com');
  });

  test('pre-fills #email from ?invite= query parameter', async () => {
    await page.goto(`${INDEX_URL}?invite=${encodeURIComponent('invited@example.com')}`, {
      waitUntil: 'domcontentloaded',
      timeout: 20000,
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(await page.$eval('#email', (e) => e.value)).toBe('invited@example.com');
  });

  test('shows full allowlist error on Create account and preserves sentence-case button labels', async () => {
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 400));

    await page.evaluate(() => {
      window.stashApp.supabase.auth.signUp = async () => ({
        data: {},
        error: {
          message: 'Database error saving new user: Stash is invite-only right now. Ask a current member to invite stranger@example.com from Settings.',
        },
      });
    });

    await page.$eval('#email', (el) => { el.value = 'stranger@example.com'; });
    await page.$eval('#password', (el) => { el.value = 'secret123'; });

    await page.click('#signin-btn');
    await new Promise((r) => setTimeout(r, 150));
    expect(await page.$eval('#signin-btn', (e) => e.textContent)).toBe('Sign in');

    await page.click('#signup-btn');
    await new Promise((r) => setTimeout(r, 150));
    expect(await page.$eval('#auth-error', (e) => e.textContent)).toBe(
      'Stash is invite-only right now. Ask a current member to invite stranger@example.com from Settings.'
    );
    expect(await page.$eval('#signup-btn', (e) => e.textContent)).toBe('Create account');
  });

  test('supports Forgot password? reset email and PASSWORD_RECOVERY update flow', async () => {
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 400));

    await page.evaluate(() => {
      window.__resetCalledWith = null;
      window.__updatePasswordCalledWith = null;
      window.stashApp.supabase.auth.resetPasswordForEmail = async (email) => {
        window.__resetCalledWith = email;
        return { data: {}, error: null };
      };
      window.stashApp.supabase.auth.updateUser = async (payload) => {
        window.__updatePasswordCalledWith = payload;
        return { data: { user: { id: 'u1', email: 'member@example.com' } }, error: null };
      };
      window.stashApp.supabase.auth.getSession = async () => ({
        data: { session: { access_token: 'tok', refresh_token: 'ref', expires_at: 9999999999, user: { id: 'u1', email: 'member@example.com' } } },
        error: null,
      });
    });

    // Step 1: Request password reset
    await page.$eval('#email', (el) => { el.value = 'member@example.com'; });
    await page.click('#forgot-password-btn');
    expect(await page.$eval('#reset-request-form', (e) => e.classList.contains('hidden'))).toBe(false);
    expect(await page.$eval('#reset-email', (e) => e.value)).toBe('member@example.com');

    await page.click('#reset-request-btn');
    await new Promise((r) => setTimeout(r, 100));
    expect(await page.evaluate(() => window.__resetCalledWith)).toBe('member@example.com');
    expect(await page.$eval('#auth-message', (e) => e.textContent)).toContain('reset link');

    // Step 2: Enter PASSWORD_RECOVERY mode and save a new password
    await page.evaluate(() => {
      window.stashApp.enterPasswordRecoveryMode();
    });
    expect(await page.$eval('#recovery-form', (e) => e.classList.contains('hidden'))).toBe(false);
    await page.$eval('#recovery-password', (el) => { el.value = 'new-secure-pass'; });
    await page.$eval('#recovery-password-confirm', (el) => { el.value = 'new-secure-pass'; });
    await page.click('#recovery-submit-btn');
    await new Promise((r) => setTimeout(r, 150));

    expect(await page.evaluate(() => window.__updatePasswordCalledWith)).toEqual({ password: 'new-secure-pass' });
    expect(await page.$eval('#main-screen', (e) => e.classList.contains('hidden'))).toBe(false);
  });
});

describe('Search without a session (STASH-N)', () => {
  test('does nothing instead of throwing when nobody is signed in', async () => {
    const errors = [];
    const onError = (err) => errors.push(err.message);
    page.on('pageerror', onError);
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.stashApp && window.stashApp.authBootstrapped);

    await page.evaluate(() => {
      const input = document.getElementById('search-input');
      input.value = 'claude';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 600)); // past the 300ms debounce
    page.off('pageerror', onError);

    expect(errors.filter((m) => m.includes("reading 'id'"))).toEqual([]);
  });
});

describe('Article audio', () => {
  const content = 'A sentence of the article. '.repeat(20);

  // Opens an article with a stubbed session, Edge Function, and saves row.
  const openArticle = async ({ status = 202, requestedMsAgo = null } = {}) => {
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.stashApp && window.stashApp.authBootstrapped);
    await page.evaluate(({ content, status, requestedMsAgo }) => {
      const app = window.stashApp;
      localStorage.clear();
      if (requestedMsAgo !== null) {
        localStorage.setItem('stash-audio-request-a1', String(Date.now() - requestedMsAgo));
      }
      window.audioRequests = [];
      window.savedAudioUrl = null;
      window.fetch = async (url, options) => {
        if (!url.includes('/functions/v1/')) return new Response('{}'); // analytics
        window.audioRequests.push({ url, body: JSON.parse(options.body) });
        return new Response(JSON.stringify(status < 400 ? { success: true, audio_url: null } : { error: 'No luck' }), { status });
      };
      app.getAccessToken = async () => 'token';
      app.getSignedAudioUrl = async () => 'data:audio/mpeg;base64,';
      app.AUDIO_POLL_INTERVAL_MS = 50;
      app.supabase.from = () => ({
        select: () => ({ eq: () => ({ single: async () => ({ data: { audio_url: window.savedAudioUrl } }) }) }),
      });
      document.getElementById('auth-screen').classList.add('hidden');
      document.getElementById('main-screen').classList.remove('hidden');
      app.openReadingPane({ id: 'a1', title: 'T', content, created_at: new Date().toISOString() });
    }, { content, status, requestedMsAgo });
    await new Promise((r) => setTimeout(r, 400));
  };

  const visibleControl = () => page.evaluate(() =>
    ['audio-player', 'audio-generating', 'audio-request-btn']
      .filter((id) => !document.getElementById(id).classList.contains('hidden')));

  afterEach(() => page.evaluate(() => window.stashApp.stopAudioPolling()));

  test('an article without audio offers a button, not an endless spinner', async () => {
    await openArticle();
    expect(await visibleControl()).toEqual(['audio-request-btn']);
  });

  test('the button requests audio, waits, and then shows the player', async () => {
    await openArticle();
    await page.click('#audio-request-btn');
    await new Promise((r) => setTimeout(r, 200));
    expect(await visibleControl()).toEqual(['audio-generating']);
    const requests = await page.evaluate(() => window.audioRequests);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toMatch(/\/functions\/v1\/request-article-audio$/);
    expect(requests[0].body).toEqual({ saveId: 'a1' });

    await page.evaluate(() => { window.savedAudioUrl = 'https://x/audio/a1.mp3'; });
    await new Promise((r) => setTimeout(r, 200));
    expect(await visibleControl()).toEqual(['audio-player']);
  });

  test('a refused request brings the button back and says why', async () => {
    await openArticle({ status: 502 });
    await page.click('#audio-request-btn');
    await new Promise((r) => setTimeout(r, 200));
    expect(await visibleControl()).toEqual(['audio-request-btn']);
    expect(await page.evaluate(() => document.body.innerText)).toContain('No luck');
  });

  test('reopening the article during the wait still shows progress', async () => {
    await openArticle({ requestedMsAgo: 60 * 1000 });
    expect(await visibleControl()).toEqual(['audio-generating']);
  });

  test('a request that never finished can be tried again', async () => {
    await openArticle({ requestedMsAgo: 11 * 60 * 1000 });
    expect(await visibleControl()).toEqual(['audio-request-btn']);
  });
});
