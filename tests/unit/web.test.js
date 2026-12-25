/**
 * Unit tests for web/app.js utility functions
 *
 * Tests pure data-manipulation functions that do not require a real DOM or
 * network connection. All functions are extracted from the global scope by
 * loading the script through Node's module system with the browser globals
 * stubbed out.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Stub the browser environment app.js expects to find
// ---------------------------------------------------------------------------

// Minimal Supabase-like client stub
const mockSupabase = {
  from: () => mockSupabase,
  select: () => mockSupabase,
  eq: () => mockSupabase,
  order: () => mockSupabase,
  limit: () => ({ data: [], error: null }),
  insert: () => ({ data: [{ id: 'new-1' }], error: null }),
  update: () => mockSupabase,
  delete: () => ({ data: [], error: null }),
};

global.window = {
  SUPABASE_URL: 'https://fake.supabase.co',
  SUPABASE_ANON_KEY: 'fake-anon-key',
};
global.supabase = {
  createClient: () => mockSupabase,
};
global.document = {
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, appendChild: () => {}, innerHTML: '' }),
  body: { appendChild: () => {}, innerHTML: '' },
  title: '',
  addEventListener: () => {},
};
global.localStorage = {
  _store: {},
  getItem: (k) => global.localStorage._store[k] ?? null,
  setItem: (k, v) => { global.localStorage._store[k] = String(v); },
  removeItem: (k) => { delete global.localStorage._store[k]; },
};
global.fetch = jest.fn();
global.navigator = { onLine: true };
global.addEventListener = () => {};

// ---------------------------------------------------------------------------
// Helper functions extracted and tested in isolation
// (These are plain functions that don't depend on DOM state)
// ---------------------------------------------------------------------------

describe('formatDate', () => {
  function formatDate(dateString) {
    if (!dateString) return '';
    const date = new Date(dateString);
    if (isNaN(date.getTime())) return '';
    return date.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  }

  test('formats a valid ISO date string', () => {
    const result = formatDate('2026-02-24T09:00:00Z');
    expect(result).toMatch(/Feb/);
    expect(result).toMatch(/2026/);
  });

  test('returns empty string for null', () => {
    expect(formatDate(null)).toBe('');
  });

  test('returns empty string for invalid date', () => {
    expect(formatDate('not-a-date')).toBe('');
  });
});

describe('truncateText', () => {
  function truncateText(text, maxLength = 150) {
    if (!text) return '';
    if (text.length <= maxLength) return text;
    return text.substring(0, maxLength).trim() + '…';
  }

  test('returns text as-is when under the limit', () => {
    expect(truncateText('Hello', 10)).toBe('Hello');
  });

  test('truncates and appends ellipsis when over the limit', () => {
    const long = 'a'.repeat(200);
    const result = truncateText(long, 150);
    expect(result.length).toBeLessThanOrEqual(151 + 1); // 150 chars + ellipsis
    expect(result.endsWith('…')).toBe(true);
  });

  test('returns empty string for null/undefined', () => {
    expect(truncateText(null)).toBe('');
    expect(truncateText(undefined)).toBe('');
  });
});

describe('getDomainFromUrl', () => {
  function getDomainFromUrl(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return url;
    }
  }

  test('strips www. prefix', () => {
    expect(getDomainFromUrl('https://www.example.com/path')).toBe('example.com');
  });

  test('handles urls without www', () => {
    expect(getDomainFromUrl('https://news.ycombinator.com')).toBe('news.ycombinator.com');
  });

  test('returns the original string for invalid urls', () => {
    expect(getDomainFromUrl('not-a-url')).toBe('not-a-url');
  });
});

describe('buildSearchFilter', () => {
  /**
   * Mirrors the client-side filter logic: returns only articles whose title
   * or site_name contains the query string (case-insensitive).
   */
  function buildSearchFilter(query) {
    if (!query || !query.trim()) return () => true;
    const q = query.toLowerCase();
    return (article) =>
      (article.title || '').toLowerCase().includes(q) ||
      (article.site_name || '').toLowerCase().includes(q);
  }

  const articles = [
    { title: 'Local-First Software', site_name: 'inkandswitch.com' },
    { title: 'AI and the Future', site_name: 'wired.com' },
    { title: 'React Performance Tips', site_name: 'reactjs.org' },
  ];

  test('returns all articles for empty query', () => {
    const filter = buildSearchFilter('');
    expect(articles.filter(filter)).toHaveLength(3);
  });

  test('filters by title (case-insensitive)', () => {
    const filter = buildSearchFilter('local');
    expect(articles.filter(filter)).toHaveLength(1);
    expect(articles.filter(filter)[0].title).toBe('Local-First Software');
  });

  test('filters by site_name', () => {
    const filter = buildSearchFilter('wired');
    expect(articles.filter(filter)).toHaveLength(1);
  });

  test('returns no results for non-matching query', () => {
    const filter = buildSearchFilter('zzznomatch');
    expect(articles.filter(filter)).toHaveLength(0);
  });
});

describe('wordCount / readingTime', () => {
  /**
   * Mirrors StashApp.wordCount (web/app.js). The saves list query no longer
   * fetches `content` (see SAVES_LIST_COLUMNS) — reading time has to come
   * from the stored `word_count` column (20260904220221_saves_word_count.sql)
   * instead of re-splitting the full article body on every render.
   */
  function wordCount(save) {
    if (!save) return null;
    if (Number.isFinite(save.word_count)) return save.word_count || null;
    const text = save.content || '';
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    return words || null;
  }

  // Mirrors StashApp.readingTime.
  function readingTime(save) {
    const words = wordCount(save);
    if (!words) return null;
    return Math.max(1, Math.round(words / 220));
  }

  test('uses the stored word_count without touching content', () => {
    const save = { word_count: 440, content: undefined };
    expect(wordCount(save)).toBe(440);
    expect(readingTime(save)).toBe(2);
  });

  test('falls back to splitting content when word_count is absent', () => {
    const save = { content: 'one two three four five' };
    expect(wordCount(save)).toBe(5);
  });

  test('a stored word_count of 0 is treated as "no content", not 0 words', () => {
    // 0 is falsy-but-Number.isFinite, so this exercises the `|| null` guard
    // rather than accidentally falling through to the content split.
    const save = { word_count: 0, content: 'ignored because word_count is present' };
    expect(wordCount(save)).toBeNull();
    expect(readingTime(save)).toBeNull();
  });

  test('returns null for a save with neither word_count nor content', () => {
    expect(wordCount({})).toBeNull();
    expect(readingTime({})).toBeNull();
  });
});

describe('PWA safe-area layout', () => {
  const cssPath = path.join(__dirname, '..', '..', 'web', 'styles.css');
  const css = fs.readFileSync(cssPath, 'utf8');

  test('main-header incorporates safe-area-inset-top in base styles', () => {
    // Base rule for .main-header must pad the top by env(safe-area-inset-top)
    // so iPad/tablet PWAs do not overlap the Apple status bar (#128).
    expect(css).toMatch(/\.main-header\s*\{[^}]*padding-top:\s*calc\([^}]*env\(safe-area-inset-top/);
  });

  test('main-header retains safe-area-inset-top in mobile breakpoint', () => {
    // Under @media (max-width: 768px), .main-header must keep safe-area-inset-top
    expect(css).toMatch(/@media\s*\(max-width:\s*768px\)\s*\{[\s\S]*?\.main-header\s*\{[^}]*padding-top:\s*calc\([^}]*env\(safe-area-inset-top/);
  });

  test('body does not have blanket safe-area padding that causes 100vh overflow', () => {
    // Blanket padding on body broke flex layouts and caused vertical scrolling jitter.
    expect(css).not.toMatch(/body\s*\{[^}]*padding:\s*env\(safe-area-inset-top\)/);
  });

  test('reading-header has safe-area-inset-top across tablet and mobile overlays', () => {
    // Tablet (max-width: 1024px) overlay needs safe-area-inset-top for reading header
    expect(css).toMatch(/@media\s*\(max-width:\s*1024px\)\s*\{[\s\S]*?\.reading-header\s*\{[^}]*padding-top:\s*calc\([^}]*env\(safe-area-inset-top/);
  });

  test('bottom-nav includes safe-area-inset-bottom and horizontal insets', () => {
    expect(css).toMatch(/\.bottom-nav\s*\{[^}]*padding-bottom:\s*env\(safe-area-inset-bottom/);
    expect(css).toMatch(/\.bottom-nav\s*\{[^}]*padding-left:\s*env\(safe-area-inset-left/);
  });
});

describe('Browser TTS fallback & persistent audio player', () => {
  const vm = require('vm');

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach(c => set.add(c)),
      remove: (...cls) => cls.forEach(c => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) set.delete(c); else set.add(c);
        } else if (force) {
          set.add(c);
        } else {
          set.delete(c);
        }
      },
      contains: (c) => set.has(c),
    };
  }

  function makeElement(id, initialClasses = []) {
    const attrs = {};
    const children = {};
    return {
      id,
      classList: makeClassList(initialClasses),
      style: {},
      textContent: '',
      innerHTML: '',
      value: '',
      href: '',
      title: '',
      offsetHeight: 48,
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => attrs[k] ?? null,
      addEventListener: () => {},
      querySelector: (sel) => children[sel] || null,
      _children: children,
    };
  }

  function createAudioHarness({ voices = [{ name: 'Samantha', lang: 'en-US' }], hasSpeechSynthesis = true } = {}) {
    const source = fs.readFileSync(
      path.join(__dirname, '..', '..', 'web', 'app.js'),
      'utf8'
    );
    const marker = '// Initialize app';
    const index = source.indexOf(marker);
    if (index === -1) throw new Error('app.js no longer ends with the init block');
    const classOnly = `${source.slice(0, index)}\nglobalThis.StashApp = StashApp;`;

    const elements = {
      'reading-pane': makeElement('reading-pane', ['hidden']),
      'reading-title': makeElement('reading-title'),
      'reading-meta': makeElement('reading-meta'),
      'reading-body': makeElement('reading-body'),
      'reading-progress-fill': makeElement('reading-progress-fill'),
      'reading-progress-percent': makeElement('reading-progress-percent'),
      'open-original-btn': makeElement('open-original-btn'),
      'archive-btn': makeElement('archive-btn'),
      'audio-player': makeElement('audio-player', ['hidden']),
      'audio-generating': makeElement('audio-generating', ['hidden']),
      'audio-play-btn': makeElement('audio-play-btn'),
      'audio-progress-bar': makeElement('audio-progress-bar'),
      'audio-progress': makeElement('audio-progress'),
      'audio-current': makeElement('audio-current'),
      'audio-duration': makeElement('audio-duration'),
      'audio-speed': makeElement('audio-speed'),
      'audio-sleep': makeElement('audio-sleep'),
      'audio-mini-player': makeElement('audio-mini-player', ['hidden']),
      'audio-mini-play-btn': makeElement('audio-mini-play-btn'),
      'audio-mini-title': makeElement('audio-mini-title'),
      'audio-mini-progress': makeElement('audio-mini-progress'),
    };
    elements['audio-play-btn']._children['.play-icon'] = makeElement('play-icon');
    elements['audio-play-btn']._children['.pause-icon'] = makeElement('pause-icon', ['hidden']);
    elements['audio-mini-play-btn']._children['.play-icon'] = makeElement('mini-play-icon', ['hidden']);
    elements['audio-mini-play-btn']._children['.pause-icon'] = makeElement('mini-pause-icon');

    const storage = {};
    const localStorageStub = {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: (k) => { delete storage[k]; },
      _store: storage,
    };

    const spokenUtterances = [];
    const speechSynthesisStub = hasSpeechSynthesis
      ? {
          getVoices: jest.fn(() => voices),
          speak: jest.fn((u) => { spokenUtterances.push(u); }),
          cancel: jest.fn(),
          addEventListener: jest.fn(),
        }
      : undefined;

    class MockUtterance {
      constructor(text) {
        this.text = text;
        this.rate = 1;
        this.onend = null;
        this.onerror = null;
      }
    }

    const audioInstances = [];
    class MockAudio {
      constructor(src) {
        this.src = src;
        this.duration = 200;
        this.currentTime = 0;
        this.playbackRate = 1;
        this._listeners = {};
        this.play = jest.fn();
        this.pause = jest.fn();
        audioInstances.push(this);
      }
      addEventListener(evt, fn) {
        if (!this._listeners[evt]) this._listeners[evt] = [];
        this._listeners[evt].push(fn);
      }
      emit(evt, arg) {
        (this._listeners[evt] || []).forEach(fn => fn(arg));
      }
    }

    const windowStub = {
      matchMedia: () => ({ matches: false }),
      speechSynthesis: speechSynthesisStub,
      SpeechSynthesisUtterance: hasSpeechSynthesis ? MockUtterance : undefined,
      addEventListener: jest.fn(),
    };

    const sandbox = {
      console,
      window: windowStub,
      SpeechSynthesisUtterance: hasSpeechSynthesis ? MockUtterance : undefined,
      Audio: MockAudio,
      document: {
        getElementById: (id) => elements[id] || null,
        querySelector: () => null,
        addEventListener: () => {},
        documentElement: { style: { setProperty: jest.fn() } },
      },
      navigator: { onLine: true },
      localStorage: localStorageStub,
      history: { state: null, pushState: jest.fn(), back: jest.fn() },
      requestAnimationFrame: (cb) => cb(),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Date,
      CONFIG: {},
    };

    vm.createContext(sandbox);
    vm.runInContext(classOnly, sandbox);

    const app = Object.create(sandbox.StashApp.prototype);
    app.audio = null;
    app.audioMode = null;
    app.audioSave = null;
    app.tts = null;
    app.isPlaying = false;
    app.audioSleepTimer = null;
    app.audioSleepMode = 'off';
    app.AUDIO_SPEED_KEY = 'stash-audio-speed';
    app.AUDIO_POS_PREFIX = 'stash-audio-pos:';
    app.AUDIO_POS_INDEX_KEY = 'stash-audio-pos-index';
    app.AUDIO_POS_MAX_ENTRIES = 50;
    app._lastAudioPosSaveAt = 0;
    app.currentSave = null;
    app.currentView = 'all';
    app.saves = [];
    app.toggleReadingStylePopover = jest.fn();
    app.flushReadingProgress = jest.fn();
    app.renderReadingBody = jest.fn();
    app.loadFullSaveContent = jest.fn();
    app.restoreReadingScrollPosition = jest.fn();
    app.getSignedAudioUrl = jest.fn(async (name) => `https://signed.example/${name}`);

    return { app, elements, storage, speechSynthesisStub, spokenUtterances, audioInstances };
  }

  const LONG_CONTENT =
    'Every major computing paradigm begins with a bottleneck in raw capability. ' +
    'It then matures into an optimization problem around distribution, latency, and unit economics. ' +
    'Inference-first infrastructure is the durable shift happening beneath the surface today.';

  test('never shows #audio-generating when audio_url is null and activates browser TTS for long articles', () => {
    const { app, elements } = createAudioHarness();
    const save = { id: 'save-1', title: 'AI Infrastructure', content: LONG_CONTENT, audio_url: null };

    app.updateAudioIndicator(save);

    expect(elements['audio-generating'].classList.contains('hidden')).toBe(true);
    expect(elements['audio-player'].classList.contains('hidden')).toBe(false);
    expect(app.audioMode).toBe('tts');
    expect(app.tts.chunks.length).toBeGreaterThanOrEqual(3);
  });

  test('hides #audio-player cleanly when speechSynthesis is missing or has no voices', () => {
    const noSynth = createAudioHarness({ hasSpeechSynthesis: false });
    const save = { id: 'save-1', title: 'Long Article', content: LONG_CONTENT, audio_url: null };
    noSynth.app.updateAudioIndicator(save);
    expect(noSynth.elements['audio-generating'].classList.contains('hidden')).toBe(true);
    expect(noSynth.elements['audio-player'].classList.contains('hidden')).toBe(true);

    const noVoices = createAudioHarness({ voices: [] });
    noVoices.app.updateAudioIndicator(save);
    expect(noVoices.elements['audio-generating'].classList.contains('hidden')).toBe(true);
    expect(noVoices.elements['audio-player'].classList.contains('hidden')).toBe(true);
  });

  test('persists playback speed and per-article position in localStorage and restores them in initAudio', async () => {
    const { app, elements, storage, audioInstances } = createAudioHarness();
    storage['stash-audio-speed'] = '1.25';
    storage['stash-audio-pos:save-audio'] = '42';

    const save = { id: 'save-audio', title: 'Recorded Article', audio_url: 'https://cdn.example/save-audio.mp3' };
    app.currentSave = save;
    await app.initAudio(save.audio_url, save);

    expect(audioInstances).toHaveLength(1);
    expect(audioInstances[0].playbackRate).toBe(1.25);
    expect(elements['audio-speed'].value).toBe('1.25');
    expect(audioInstances[0].currentTime).toBe(42);
    expect(elements['audio-current'].textContent).toBe('0:42');

    // Changing speed persists to localStorage
    app.setAudioSpeed(1.5);
    expect(storage['stash-audio-speed']).toBe('1.5');
    expect(audioInstances[0].playbackRate).toBe(1.5);

    // Skipping +15s / -15s updates currentTime and persists position
    app.skipAudio(15);
    expect(audioInstances[0].currentTime).toBe(57);
    expect(storage['stash-audio-pos:save-audio']).toBe('57');

    app.skipAudio(-15);
    expect(audioInstances[0].currentTime).toBe(42);
  });

  test('caps localStorage position entries to avoid quota bloat', () => {
    const { app, storage } = createAudioHarness();
    app.AUDIO_POS_MAX_ENTRIES = 3;

    app.saveAudioPosition('a', 10);
    app.saveAudioPosition('b', 20);
    app.saveAudioPosition('c', 30);
    app.saveAudioPosition('d', 40);

    expect(storage['stash-audio-pos:a']).toBeUndefined();
    expect(storage['stash-audio-pos:b']).toBe('20');
    expect(storage['stash-audio-pos:c']).toBe('30');
    expect(storage['stash-audio-pos:d']).toBe('40');
  });

  test('closing reading pane transfers active playback to #audio-mini-player and reopening preserves playback', () => {
    const { app, elements, speechSynthesisStub, spokenUtterances } = createAudioHarness();
    const save = {
      id: 'save-tts',
      title: 'The AI Infrastructure Shift',
      content: LONG_CONTENT,
      audio_url: null,
      created_at: '2026-12-09T12:00:00Z',
    };

    app.openReadingPane(save);
    expect(app.audioMode).toBe('tts');

    // Start TTS playback
    app.toggleAudioPlayback();
    expect(app.isPlaying).toBe(true);
    expect(spokenUtterances).toHaveLength(1);

    // Advance to chunk 1
    app.skipAudio(15);
    expect(app.tts.index).toBeGreaterThanOrEqual(1);
    const activeIndex = app.tts.index;

    // Close reading pane — audio stays playing in mini-player
    app.closeReadingPane();
    expect(app.isPlaying).toBe(true);
    expect(app.audioMode).toBe('tts');
    expect(elements['audio-mini-player'].classList.contains('hidden')).toBe(false);
    expect(elements['audio-mini-title'].textContent).toBe('The AI Infrastructure Shift');

    // Reopen the playing article — does not restart playback and hides mini-player
    const speakCallsBeforeReopen = speechSynthesisStub.speak.mock.calls.length;
    app.openReadingPane(save);
    expect(app.isPlaying).toBe(true);
    expect(app.tts.index).toBe(activeIndex);
    expect(speechSynthesisStub.speak.mock.calls.length).toBe(speakCallsBeforeReopen);
    expect(elements['audio-mini-player'].classList.contains('hidden')).toBe(true);

    // Switching to a different article cancels pending speechSynthesis utterances
    const otherSave = {
      id: 'save-other',
      title: 'Another Article',
      content: LONG_CONTENT,
      audio_url: null,
      created_at: '2026-12-10T12:00:00Z',
    };
    const cancelCountBefore = speechSynthesisStub.cancel.mock.calls.length;
    app.openReadingPane(otherSave);
    expect(speechSynthesisStub.cancel.mock.calls.length).toBeGreaterThan(cancelCountBefore);
    expect(app.audioSave.id).toBe('save-other');
    expect(app.isPlaying).toBe(false);
  });

  test('sleep timer pauses active playback when triggered', () => {
    jest.useFakeTimers();
    try {
      const { app, elements } = createAudioHarness();
      const save = { id: 'save-sleep', title: 'Night Reading', content: LONG_CONTENT, audio_url: null };
      app.updateAudioIndicator(save);
      app.toggleAudioPlayback();
      expect(app.isPlaying).toBe(true);

      app.setAudioSleepTimer('15');
      expect(app.audioSleepMode).toBe('15');

      jest.advanceTimersByTime(15 * 60 * 1000);
      expect(app.isPlaying).toBe(false);
      expect(app.audioSleepMode).toBe('off');
      expect(elements['audio-sleep'].value).toBe('off');
    } finally {
      jest.useRealTimers();
    }
  });
});


