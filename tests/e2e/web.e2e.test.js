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

describe('Stash Web App — Persistent Podcast Mini-Player, Resume & Chapters', () => {
  const MOCK_EPISODES = [
    {
      id: 'ep-1',
      title: 'Morning Briefing: AI Agents & Web Performance',
      description: 'Today we cover local-first apps and CSS container queries.',
      audio_url: 'https://cdn.example.com/ep1.mp3',
      duration_seconds: 860,
      created_at: '2026-12-11T08:00:00Z',
      artwork_url: '',
      chapters: [
        { startTime: 0, title: 'Intro' },
        { startTime: 105, title: 'Scaling Local-First Apps' },
        { startTime: 390, title: 'Why CSS Container Queries Win' },
        { startTime: 615, title: 'Closing Notes' },
      ],
    },
    {
      id: 'ep-2',
      title: 'Weekly Tech Roundup',
      description: '',
      audio_url: 'https://cdn.example.com/ep2.mp3',
      duration_seconds: 665,
      created_at: '2026-12-09T08:00:00Z',
      artwork_url: '',
      chapters: [
        { startTime: 0, title: 'Opening' },
        { startTime: 240, title: 'Browser Engines' },
      ],
    },
  ];

  async function setupPodcastSession(initialStorage = {}) {
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(INDEX_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForFunction(() => window.stashApp && window.stashApp.authBootstrapped);

    await page.evaluate((episodes, storageSeed) => {
      localStorage.removeItem('stash-podcast-positions');
      localStorage.removeItem('stash-podcast-speed');
      localStorage.removeItem('stash-podcast-last-episode');
      for (const [k, v] of Object.entries(storageSeed)) {
        localStorage.setItem(k, v);
      }

      // Deterministic Audio stub so play/pause/seek/duration/events work offline
      class FakeAudio extends EventTarget {
        constructor(src = '') {
          super();
          this._src = src;
          this.currentTime = 0;
          this.duration = 860;
          this.playbackRate = 1;
          this.paused = true;
          this.readyState = 4;
          this.preload = 'metadata';
        }
        get src() { return this._src; }
        set src(val) {
          this._src = val;
          const match = episodes.find((e) => e.audio_url === val);
          this.duration = match ? match.duration_seconds : 600;
          this.currentTime = 0;
          this.readyState = 4;
          queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata')));
        }
        removeAttribute(attr) { if (attr === 'src') this._src = ''; }
        load() {}
        play() {
          this.paused = false;
          this.dispatchEvent(new Event('play'));
          return Promise.resolve();
        }
        pause() {
          this.paused = true;
          this.dispatchEvent(new Event('pause'));
        }
      }
      window.Audio = FakeAudio;

      // Track Media Session calls
      window.__mediaSessionCalls = { actions: {}, metadata: null };
      try {
        Object.defineProperty(navigator, 'mediaSession', {
          configurable: true,
          value: {
            set metadata(v) { window.__mediaSessionCalls.metadata = v; },
            get metadata() { return window.__mediaSessionCalls.metadata; },
            playbackState: 'none',
            setActionHandler: (action, fn) => { window.__mediaSessionCalls.actions[action] = fn; },
            setPositionState: (state) => { window.__mediaSessionCalls.positionState = state; },
          },
        });
      } catch {}

      document.getElementById('auth-screen').classList.add('hidden');
      document.getElementById('main-screen').classList.remove('hidden');

      const app = window.stashApp;
      app.user = { id: 'user-1', email: 'test@example.com' };
      app.podcastAudio = null;
      app.currentPodcast = null;
      app.podcastPlaying = false;
      app.podcastSpeed = window.StashPodcastPlayer.getPreferredSpeed();

      app.supabase.from = (table) => {
        if (table === 'podcast_episodes') {
          return {
            select: (cols) => {
              window.__lastPodcastSelect = cols;
              return {
                order: async () => ({ data: episodes, error: null }),
              };
            },
          };
        }
        if (table === 'podcast_feeds') {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({ data: { token: 'tok-1', subscribed: true }, error: null }),
              }),
            }),
          };
        }
        // saves table for All Saves / Archived view switching
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  range: async () => ({ data: [], error: null }),
                }),
              }),
              order: () => ({
                range: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      };
    }, MOCK_EPISODES, initialStorage);
  }

  afterAll(async () => {
    await page.setViewport({ width: 800, height: 600, isMobile: false, hasTouch: false });
  });

  test('selects chapters, renders Resume button + progress bar, and plays continuously across tab switches', async () => {
    await setupPodcastSession({
      'stash-podcast-positions': JSON.stringify({ 'ep-2': 252 }),
    });

    await page.evaluate(() => window.stashApp.setView('podcasts'));
    await page.waitForSelector('.podcast-episode');

    // Verifies chapters column is included in the query
    const selectedCols = await page.evaluate(() => window.__lastPodcastSelect);
    expect(selectedCols).toContain('chapters');

    // Episode 2 shows Resume 4:12 and a progress bar
    const ep2BtnText = await page.$eval(
      '.podcast-episode[data-episode-id="ep-2"] .podcast-resume-btn',
      (el) => el.textContent.trim()
    );
    expect(ep2BtnText).toContain('Resume 4:12');
    const hasResumeBar = await page.$('.podcast-episode[data-episode-id="ep-2"] .podcast-resume-bar');
    expect(hasResumeBar).not.toBeNull();

    // Start playing Episode 1
    await page.click('.podcast-episode[data-episode-id="ep-1"] .podcast-play-btn');
    await page.waitForFunction(() => !document.getElementById('podcast-mini-player').classList.contains('hidden'));

    // Mini-player docks directly above .bottom-nav without overlapping it
    const layout = await page.evaluate(() => {
      const mini = document.getElementById('podcast-mini-player').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
      const miniHeightVar = document.documentElement.style.getPropertyValue('--mini-player-height');
      return {
        miniBottom: Math.round(mini.bottom),
        navTop: Math.round(nav.top),
        miniHeight: mini.height,
        miniHeightVar,
        title: document.getElementById('mini-player-title').textContent,
      };
    });
    expect(layout.title).toBe('Morning Briefing: AI Agents & Web Performance');
    expect(layout.miniBottom).toBeLessThanOrEqual(layout.navTop + 1);
    expect(parseInt(layout.miniHeightVar, 10)).toBeGreaterThan(0);

    // Advance playback and switch across All Saves, Archived, and Settings
    await page.evaluate(() => {
      window.stashApp.podcastAudio.currentTime = 120;
      window.stashApp.__audioRefBeforeSwitch = window.stashApp.podcastAudio;
    });

    for (const view of ['all', 'archived', 'settings']) {
      await page.click(`.bottom-nav-item[data-view="${view}"]`);
      await new Promise((r) => setTimeout(r, 80));
      const state = await page.evaluate(() => ({
        playing: window.stashApp.podcastPlaying,
        sameAudio: window.stashApp.podcastAudio === window.stashApp.__audioRefBeforeSwitch,
        currentTime: window.stashApp.podcastAudio.currentTime,
        miniHidden: document.getElementById('podcast-mini-player').classList.contains('hidden'),
      }));
      expect(state.playing).toBe(true);
      expect(state.sameAudio).toBe(true);
      expect(state.currentTime).toBe(120);
      expect(state.miniHidden).toBe(false);
    }
  });

  test('chapter rows seek playback and highlight the active chapter, and speed/skip/dismiss work', async () => {
    await setupPodcastSession();
    await page.evaluate(() => window.stashApp.setView('podcasts'));
    await page.waitForSelector('.podcast-episode');

    // Start Episode 1
    await page.click('.podcast-episode[data-episode-id="ep-1"] .podcast-play-btn');
    await page.waitForSelector('.podcast-episode--active .podcast-chapter-row');

    // Click chapter "Scaling Local-First Apps" (startTime: 105)
    await page.$eval(
      '.podcast-episode--active .podcast-chapter-row[data-chapter-index="1"]',
      (el) => el.scrollIntoView({ block: 'center' })
    );
    await page.click('.podcast-episode--active .podcast-chapter-row[data-chapter-index="1"]');
    const afterChapter = await page.evaluate(() => ({
      currentTime: window.stashApp.podcastAudio.currentTime,
      activeIdx: document.querySelector('.podcast-episode--active .podcast-chapter-row--active')?.dataset.chapterIndex,
    }));
    expect(afterChapter.currentTime).toBe(105);
    expect(afterChapter.activeIdx).toBe('1');

    // +30s and -15s controls
    await page.click('#mini-player-forward');
    expect(await page.evaluate(() => window.stashApp.podcastAudio.currentTime)).toBe(135);
    await page.click('#mini-player-back');
    expect(await page.evaluate(() => window.stashApp.podcastAudio.currentTime)).toBe(120);

    // Speed control persists to localStorage and updates playbackRate
    await page.select('#mini-player-speed', '1.5');
    const speedState = await page.evaluate(() => ({
      rate: window.stashApp.podcastAudio.playbackRate,
      stored: localStorage.getItem('stash-podcast-speed'),
      cardVal: document.querySelector('.podcast-episode--active .podcast-card-speed')?.value,
    }));
    expect(speedState.rate).toBe(1.5);
    expect(speedState.stored).toBe('1.5');
    expect(speedState.cardVal).toBe('1.5');

    // Media Session handlers registered
    const msHandlers = await page.evaluate(() => Object.keys(window.__mediaSessionCalls.actions));
    expect(msHandlers).toEqual(expect.arrayContaining(['play', 'pause', 'seekbackward', 'seekforward', 'seekto']));

    // Dismiss hides mini-player and pauses playback
    await page.click('#mini-player-dismiss');
    const afterDismiss = await page.evaluate(() => ({
      hidden: document.getElementById('podcast-mini-player').classList.contains('hidden'),
      playing: window.stashApp.podcastPlaying,
      savedPos: window.StashPodcastPlayer.getEpisodePosition(undefined, 'ep-1'),
    }));
    expect(afterDismiss.hidden).toBe(true);
    expect(afterDismiss.playing).toBe(false);
    expect(afterDismiss.savedPos).toBe(120);
  });

  test('restores last episode position & speed on reload and pauses podcast when reading-pane TTS starts', async () => {
    await setupPodcastSession({
      'stash-podcast-speed': '1.25',
      'stash-podcast-positions': JSON.stringify({ 'ep-1': 222 }),
      'stash-podcast-last-episode': JSON.stringify(MOCK_EPISODES[0]),
    });

    await page.evaluate(() => window.stashApp.restoreLastPodcast());
    await new Promise((r) => setTimeout(r, 50));

    const restored = await page.evaluate(() => ({
      hidden: document.getElementById('podcast-mini-player').classList.contains('hidden'),
      speed: window.stashApp.podcastAudio.playbackRate,
      currentTime: window.stashApp.podcastAudio.currentTime,
      elapsed: document.getElementById('mini-player-elapsed').textContent,
    }));
    expect(restored.hidden).toBe(false);
    expect(restored.speed).toBe(1.25);
    expect(restored.currentTime).toBe(222);
    expect(restored.elapsed).toBe('3:42');

    // Start podcast playback, then start reading-pane TTS -> podcast must pause
    await page.click('#mini-player-play');
    expect(await page.evaluate(() => window.stashApp.podcastPlaying)).toBe(true);

    await page.evaluate(() => {
      window.stashApp.audio = new window.Audio('https://cdn.example.com/tts.mp3');
      window.stashApp.isPlaying = false;
      window.stashApp.toggleAudioPlayback();
    });

    const afterTts = await page.evaluate(() => ({
      ttsPlaying: window.stashApp.isPlaying,
      podcastPlaying: window.stashApp.podcastPlaying,
      podcastPaused: window.stashApp.podcastAudio.paused,
    }));
    expect(afterTts.ttsPlaying).toBe(true);
    expect(afterTts.podcastPlaying).toBe(false);
    expect(afterTts.podcastPaused).toBe(true);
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
