/**
 * Unit tests for web/podcast-player-lib.js
 *
 * Loads the browser script into a Node vm sandbox (matching save.test.js and
 * offline-lib.test.js) and verifies formatting, seek clamping, speed
 * normalization, chapter parsing/highlighting, and localStorage persistence.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadLib() {
  const src = fs.readFileSync(
    path.resolve(__dirname, '../../web/podcast-player-lib.js'),
    'utf8'
  );
  const sandbox = { self: {} };
  vm.runInNewContext(src, sandbox);
  return sandbox.self.StashPodcastPlayer;
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

describe('StashPodcastPlayer', () => {
  const lib = loadLib();

  describe('formatTime & formatRemaining', () => {
    test('formats minutes and seconds', () => {
      expect(lib.formatTime(0)).toBe('0:00');
      expect(lib.formatTime(-5)).toBe('0:00');
      expect(lib.formatTime(NaN)).toBe('0:00');
      expect(lib.formatTime(65)).toBe('1:05');
      expect(lib.formatTime(252)).toBe('4:12');
      expect(lib.formatTime(860)).toBe('14:20');
    });

    test('formats hours when >= 3600s', () => {
      expect(lib.formatTime(3600)).toBe('1:00:00');
      expect(lib.formatTime(3725)).toBe('1:02:05');
    });

    test('formats remaining time with leading minus', () => {
      expect(lib.formatRemaining(222, 860)).toBe('-10:38');
      expect(lib.formatRemaining(860, 860)).toBe('-0:00');
      expect(lib.formatRemaining(900, 860)).toBe('-0:00');
      expect(lib.formatRemaining(10, 0)).toBe('-0:00');
    });
  });

  describe('clampSeekTime', () => {
    test('clamps within [0, duration]', () => {
      expect(lib.clampSeekTime(-15, 600)).toBe(0);
      expect(lib.clampSeekTime(120, 600)).toBe(120);
      expect(lib.clampSeekTime(650, 600)).toBe(600);
      expect(lib.clampSeekTime(NaN, 600)).toBe(0);
    });

    test('allows positive seeks when duration is unknown (0 or NaN)', () => {
      expect(lib.clampSeekTime(45, 0)).toBe(45);
      expect(lib.clampSeekTime(-10, NaN)).toBe(0);
    });
  });

  describe('normalizeSpeed & speed persistence', () => {
    test('supports 0.75x through 2x and defaults invalid values to 1', () => {
      expect(lib.SPEEDS).toEqual([0.75, 1, 1.1, 1.25, 1.5, 2]);
      expect(lib.normalizeSpeed('1.25')).toBe(1.25);
      expect(lib.normalizeSpeed(1.5)).toBe(1.5);
      expect(lib.normalizeSpeed('0.75')).toBe(0.75);
      expect(lib.normalizeSpeed('2')).toBe(2);
      expect(lib.normalizeSpeed('3.5')).toBe(1);
      expect(lib.normalizeSpeed(null)).toBe(1);
    });

    test('persists and restores preferred playback speed', () => {
      const storage = createMemoryStorage();
      expect(lib.getPreferredSpeed(storage)).toBe(1);
      lib.savePreferredSpeed(storage, 1.5);
      expect(lib.getPreferredSpeed(storage)).toBe(1.5);
      lib.savePreferredSpeed(storage, 'invalid');
      expect(lib.getPreferredSpeed(storage)).toBe(1);
    });
  });

  describe('normalizeChapters & getActiveChapterIndex', () => {
    test('filters invalid entries and sorts by startTime ascending', () => {
      const raw = [
        { startTime: 390, title: 'Why CSS Container Queries Win' },
        { startTime: 0, title: 'Intro' },
        { startTime: -5, title: 'Invalid negative' },
        { startTime: 105, title: '  Scaling Local-First Apps  ' },
        { startTime: 200, title: '   ' },
        null,
      ];
      expect(lib.normalizeChapters(raw)).toEqual([
        { startTime: 0, title: 'Intro' },
        { startTime: 105, title: 'Scaling Local-First Apps' },
        { startTime: 390, title: 'Why CSS Container Queries Win' },
      ]);
    });

    test('returns active chapter index for playback timestamps', () => {
      const chapters = [
        { startTime: 0, title: 'Intro' },
        { startTime: 105, title: 'Scaling Local-First Apps' },
        { startTime: 390, title: 'Why CSS Container Queries Win' },
        { startTime: 615, title: 'Closing Notes' },
      ];
      expect(lib.getActiveChapterIndex(chapters, 0)).toBe(0);
      expect(lib.getActiveChapterIndex(chapters, 104)).toBe(0);
      expect(lib.getActiveChapterIndex(chapters, 105)).toBe(1);
      expect(lib.getActiveChapterIndex(chapters, 222)).toBe(1);
      expect(lib.getActiveChapterIndex(chapters, 615)).toBe(3);
      expect(lib.getActiveChapterIndex(chapters, 800)).toBe(3);
      expect(lib.getActiveChapterIndex([], 10)).toBe(-1);
    });
  });

  describe('per-episode position persistence', () => {
    test('saves, reads, and clears playback positions per episode', () => {
      const storage = createMemoryStorage();
      expect(lib.getEpisodePosition(storage, 'ep-1')).toBe(0);

      lib.saveEpisodePosition(storage, 'ep-1', 252.8, 860);
      lib.saveEpisodePosition(storage, 'ep-2', 45.2, 600);
      expect(lib.getEpisodePosition(storage, 'ep-1')).toBe(252);
      expect(lib.getEpisodePosition(storage, 'ep-2')).toBe(45);

      lib.clearEpisodePosition(storage, 'ep-1');
      expect(lib.getEpisodePosition(storage, 'ep-1')).toBe(0);
      expect(lib.getEpisodePosition(storage, 'ep-2')).toBe(45);
    });

    test('clears saved position when episode reaches the end', () => {
      const storage = createMemoryStorage();
      lib.saveEpisodePosition(storage, 'ep-1', 300, 600);
      expect(lib.getEpisodePosition(storage, 'ep-1')).toBe(300);

      // Within 2s of end -> cleared
      lib.saveEpisodePosition(storage, 'ep-1', 599, 600);
      expect(lib.getEpisodePosition(storage, 'ep-1')).toBe(0);
    });

    test('recovers gracefully from corrupted JSON in localStorage', () => {
      const storage = createMemoryStorage();
      storage.setItem(lib.STORAGE_KEY_POSITIONS, '{not-valid-json');
      expect(lib.getEpisodePosition(storage, 'ep-1')).toBe(0);
    });
  });

  describe('last-episode persistence', () => {
    test('saves, restores, and clears last episode metadata', () => {
      const storage = createMemoryStorage();
      expect(lib.getLastEpisode(storage)).toBeNull();

      lib.saveLastEpisode(storage, {
        id: 'ep-1',
        title: 'Morning Briefing',
        audio_url: 'https://example.com/ep1.mp3',
        duration_seconds: 860,
        artwork_url: 'https://example.com/art.png',
        created_at: '2026-12-11T08:00:00Z',
        chapters: [{ startTime: 0, title: 'Intro' }],
      });

      const restored = lib.getLastEpisode(storage);
      expect(restored).toEqual({
        id: 'ep-1',
        title: 'Morning Briefing',
        audio_url: 'https://example.com/ep1.mp3',
        duration_seconds: 860,
        artwork_url: 'https://example.com/art.png',
        created_at: '2026-12-11T08:00:00Z',
        chapters: [{ startTime: 0, title: 'Intro' }],
      });

      lib.clearLastEpisode(storage);
      expect(lib.getLastEpisode(storage)).toBeNull();
    });
  });
});
