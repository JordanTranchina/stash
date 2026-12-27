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

describe('Capture Tools in Settings and Add URL modal', () => {
  beforeEach(async () => {
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.stashApp && window.stashApp.authBootstrapped);
    await page.evaluate(() => {
      document.getElementById('auth-screen').classList.add('hidden');
      document.getElementById('main-screen').classList.remove('hidden');
      window.stashApp.user = { id: 'test-user', email: 'me@example.com' };
      // Mock save_tokens lookup for Share Sheet modal
      window.stashApp.supabase.from = (table) => ({
        select: () => ({
          eq: () => ({
            single: async () => {
              if (table === 'save_tokens') {
                return { data: { token: 'test-save-token-123' }, error: null };
              }
              return { data: null, error: null };
            },
          }),
          order: async () => ({ data: [], error: null }),
        }),
      });
      window.stashApp.setView('settings');
    });
  });

  test('places Capture Tools between General and Appearance with all four tools', async () => {
    const headings = await page.$$eval('#settings-list .settings-section > h3', (els) =>
      els.map((el) => el.textContent.trim())
    );
    expect(headings.slice(0, 3)).toEqual(['General', 'Capture Tools', 'Appearance']);

    const toolTitles = await page.$$eval('#capture-tools-section .capture-tool-title', (els) =>
      els.map((el) => el.textContent.trim())
    );
    expect(toolTitles).toEqual([
      'Chrome Extension',
      'Firefox Extension',
      'Bookmarklet',
      'Set Up Share Sheet Save',
    ]);
  });

  test('configures Chrome and Firefox download links and toggles collapsible install guides', async () => {
    const links = await page.evaluate(() => ({
      chromeHref: document.getElementById('chrome-extension-download-link').getAttribute('href'),
      firefoxHref: document.getElementById('firefox-extension-download-link').getAttribute('href'),
      expectedChrome: CONFIG.CHROME_EXTENSION_URL,
      expectedFirefox: CONFIG.FIREFOX_EXTENSION_URL,
      chromeGuideHidden: document.getElementById('chrome-install-guide').classList.contains('hidden'),
      firefoxGuideHidden: document.getElementById('firefox-install-guide').classList.contains('hidden'),
    }));

    expect(links.chromeHref).toBe(links.expectedChrome);
    expect(links.firefoxHref).toBe(links.expectedFirefox);
    expect(links.chromeGuideHidden).toBe(true);
    expect(links.firefoxGuideHidden).toBe(true);

    // Toggle Chrome install guide open and closed
    await page.click('#chrome-guide-info-btn');
    expect(await page.$eval('#chrome-install-guide', (e) => e.classList.contains('hidden'))).toBe(false);
    expect(await page.$eval('#chrome-guide-info-btn', (e) => e.getAttribute('aria-expanded'))).toBe('true');

    await page.click('#chrome-guide-toggle-btn');
    expect(await page.$eval('#chrome-install-guide', (e) => e.classList.contains('hidden'))).toBe(true);

    // Toggle Firefox install guide open
    await page.click('#firefox-guide-info-btn');
    expect(await page.$eval('#firefox-install-guide', (e) => e.classList.contains('hidden'))).toBe(false);
    expect(await page.$eval('#firefox-install-guide', (e) => e.textContent)).toContain('about:debugging');
  });

  test('links Bookmarklet to bookmarklet.html in a new tab', async () => {
    const bookmarkletLink = await page.evaluate(() => {
      const el = document.getElementById('bookmarklet-settings-link');
      return {
        href: el.getAttribute('href'),
        target: el.getAttribute('target'),
      };
    });
    expect(bookmarkletLink.href).toBe('bookmarklet.html');
    expect(bookmarkletLink.target).toBe('_blank');
  });

  test('opens Share Sheet Save modal with Get the Shortcut visible and manual steps collapsed', async () => {
    await page.$eval('#share-token-settings-btn', (el) => el.scrollIntoView({ block: 'center' }));
    await page.click('#share-token-settings-btn');
    await page.waitForFunction(() => !document.getElementById('share-token-modal').classList.contains('hidden'));

    const state = await page.evaluate(() => ({
      shortcutHidden: document.getElementById('share-token-get-shortcut').classList.contains('hidden'),
      shortcutHref: document.getElementById('share-token-get-shortcut-link').getAttribute('href'),
      expectedUrl: CONFIG.IOS_SHORTCUT_URL,
      manualOpen: document.querySelector('#share-token-modal .share-token-manual').open,
    }));

    expect(state.shortcutHidden).toBe(false);
    expect(state.shortcutHref).toBe(state.expectedUrl);
    expect(state.manualOpen).toBe(false);
  });

  test('Add URL modal links to Capture Tools and bookmarklet', async () => {
    await page.evaluate(() => {
      window.stashApp.setView('all');
      window.stashApp.showAddUrlModal();
    });

    const bookmarkletHref = await page.$eval('#add-url-bookmarklet-link', (el) => el.getAttribute('href'));
    expect(bookmarkletHref).toBe('bookmarklet.html');

    await page.click('#add-url-capture-tools-link');
    const afterClick = await page.evaluate(() => ({
      modalHidden: document.getElementById('add-url-modal').classList.contains('hidden'),
      settingsHidden: document.getElementById('settings-view').classList.contains('hidden'),
    }));

    expect(afterClick.modalHidden).toBe(true);
    expect(afterClick.settingsHidden).toBe(false);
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
