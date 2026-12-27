// Pure helpers and localStorage persistence for the persistent podcast player.
// Attached to self.StashPodcastPlayer so web/app.js can use it directly without
// a build step and unit tests can load it in a Node vm sandbox.
(function (root) {
  'use strict';

  const SPEEDS = [0.75, 1, 1.1, 1.25, 1.5, 2];
  const STORAGE_KEY_POSITIONS = 'stash-podcast-positions';
  const STORAGE_KEY_SPEED = 'stash-podcast-speed';
  const STORAGE_KEY_LAST_EPISODE = 'stash-podcast-last-episode';
  const MAX_STORED_POSITIONS = 100;

  function resolveStorage(storage) {
    if (storage) return storage;
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      return null;
    }
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours > 0) {
      return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  function formatRemaining(currentTime, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return '-0:00';
    const current = Number.isFinite(currentTime) && currentTime > 0 ? currentTime : 0;
    const remaining = Math.max(0, duration - current);
    return `-${formatTime(remaining)}`;
  }

  function clampSeekTime(time, duration) {
    if (!Number.isFinite(time)) return 0;
    const max = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
    return Math.min(max, Math.max(0, time));
  }

  function normalizeSpeed(value) {
    const parsed = parseFloat(value);
    if (!Number.isFinite(parsed)) return 1;
    const exact = SPEEDS.find((s) => Math.abs(s - parsed) < 0.001);
    return exact !== undefined ? exact : 1;
  }

  function formatSpeed(speed) {
    return `${normalizeSpeed(speed)}x`;
  }

  function normalizeChapters(chapters) {
    if (!Array.isArray(chapters)) return [];
    return chapters
      .map((ch) => {
        if (!ch || typeof ch !== 'object') return null;
        const startTime = Number(ch.startTime);
        const title = typeof ch.title === 'string' ? ch.title.trim() : '';
        if (!Number.isFinite(startTime) || startTime < 0 || !title) return null;
        return { startTime, title };
      })
      .filter(Boolean)
      .sort((a, b) => a.startTime - b.startTime);
  }

  function getActiveChapterIndex(chapters, currentTime) {
    if (!Array.isArray(chapters) || chapters.length === 0) return -1;
    const t = Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0;
    let active = -1;
    for (let i = 0; i < chapters.length; i++) {
      if (chapters[i].startTime <= t + 0.05) {
        active = i;
      } else {
        break;
      }
    }
    return active;
  }

  function getSavedPositions(storage) {
    const store = resolveStorage(storage);
    if (!store) return {};
    try {
      const raw = store.getItem(STORAGE_KEY_POSITIONS);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed;
    } catch {
      return {};
    }
  }

  function writeSavedPositions(store, positions) {
    try {
      const keys = Object.keys(positions);
      if (keys.length > MAX_STORED_POSITIONS) {
        const dropCount = keys.length - MAX_STORED_POSITIONS;
        for (let i = 0; i < dropCount; i++) {
          delete positions[keys[i]];
        }
      }
      store.setItem(STORAGE_KEY_POSITIONS, JSON.stringify(positions));
    } catch {
      // Ignore storage quota / private-browsing errors.
    }
  }

  function getEpisodePosition(storage, episodeId) {
    if (!episodeId) return 0;
    const positions = getSavedPositions(storage);
    const val = Number(positions[String(episodeId)]);
    return Number.isFinite(val) && val > 0 ? val : 0;
  }

  function saveEpisodePosition(storage, episodeId, time, duration) {
    const store = resolveStorage(storage);
    if (!store || !episodeId) return;
    const key = String(episodeId);
    const positions = getSavedPositions(store);

    if (!Number.isFinite(time) || time < 1) {
      if (key in positions) {
        delete positions[key];
        writeSavedPositions(store, positions);
      }
      return;
    }

    if (Number.isFinite(duration) && duration > 0 && duration - time <= 2) {
      if (key in positions) {
        delete positions[key];
        writeSavedPositions(store, positions);
      }
      return;
    }

    // Re-insert so recently updated entries stay at the end for eviction order.
    delete positions[key];
    positions[key] = Math.floor(time);
    writeSavedPositions(store, positions);
  }

  function clearEpisodePosition(storage, episodeId) {
    const store = resolveStorage(storage);
    if (!store || !episodeId) return;
    const key = String(episodeId);
    const positions = getSavedPositions(store);
    if (key in positions) {
      delete positions[key];
      writeSavedPositions(store, positions);
    }
  }

  function getPreferredSpeed(storage) {
    const store = resolveStorage(storage);
    if (!store) return 1;
    try {
      return normalizeSpeed(store.getItem(STORAGE_KEY_SPEED));
    } catch {
      return 1;
    }
  }

  function savePreferredSpeed(storage, speed) {
    const store = resolveStorage(storage);
    const normalized = normalizeSpeed(speed);
    if (!store) return normalized;
    try {
      store.setItem(STORAGE_KEY_SPEED, String(normalized));
    } catch {
      // Ignore storage quota / private-browsing errors.
    }
    return normalized;
  }

  function getLastEpisode(storage) {
    const store = resolveStorage(storage);
    if (!store) return null;
    try {
      const raw = store.getItem(STORAGE_KEY_LAST_EPISODE);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.id || !parsed.audio_url) {
        return null;
      }
      return {
        id: String(parsed.id),
        title: typeof parsed.title === 'string' ? parsed.title : 'Untitled Episode',
        audio_url: String(parsed.audio_url),
        duration_seconds: Number.isFinite(Number(parsed.duration_seconds)) ? Number(parsed.duration_seconds) : 0,
        artwork_url: typeof parsed.artwork_url === 'string' ? parsed.artwork_url : '',
        created_at: typeof parsed.created_at === 'string' ? parsed.created_at : '',
        chapters: normalizeChapters(parsed.chapters),
      };
    } catch {
      return null;
    }
  }

  function saveLastEpisode(storage, episode) {
    const store = resolveStorage(storage);
    if (!store || !episode || !episode.id || !episode.audio_url) return;
    try {
      const snapshot = {
        id: String(episode.id),
        title: episode.title || 'Untitled Episode',
        audio_url: episode.audio_url,
        duration_seconds: Number.isFinite(Number(episode.duration_seconds)) ? Number(episode.duration_seconds) : 0,
        artwork_url: episode.artwork_url || '',
        created_at: episode.created_at || '',
        chapters: normalizeChapters(episode.chapters),
      };
      store.setItem(STORAGE_KEY_LAST_EPISODE, JSON.stringify(snapshot));
    } catch {
      // Ignore storage quota / private-browsing errors.
    }
  }

  function clearLastEpisode(storage) {
    const store = resolveStorage(storage);
    if (!store) return;
    try {
      store.removeItem(STORAGE_KEY_LAST_EPISODE);
    } catch {
      // Ignore storage errors.
    }
  }

  root.StashPodcastPlayer = {
    SPEEDS,
    STORAGE_KEY_POSITIONS,
    STORAGE_KEY_SPEED,
    STORAGE_KEY_LAST_EPISODE,
    formatTime,
    formatRemaining,
    clampSeekTime,
    normalizeSpeed,
    formatSpeed,
    normalizeChapters,
    getActiveChapterIndex,
    getSavedPositions,
    getEpisodePosition,
    saveEpisodePosition,
    clearEpisodePosition,
    getPreferredSpeed,
    savePreferredSpeed,
    getLastEpisode,
    saveLastEpisode,
    clearLastEpisode,
  };
})(typeof self !== 'undefined' ? self : this);
