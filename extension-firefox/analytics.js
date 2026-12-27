// Canonical usage-analytics client for the web app, save.html (mobile Quick
// Save / PWA share target), sw.js (Background Sync drain of queued offline
// saves), and both browser extensions (synced into extension/analytics.js and
// extension-firefox/analytics.js via `npm run sync:firefox-extension`).
//
// Posts directly to PostHog's HTTP capture API via fetch rather than loading
// the official posthog-js SDK (which MV3 extensions can't load remotely) so
// save/read/sort events are tracked identically from every client. See
// extension/sentry-lite.js for the fuller rationale behind hand-rolling a
// REST client instead.
//
// Exposed on `self` so it works in a page (self === window), a Service Worker
// (imported via importScripts), and a Firefox MV3 event page — same pattern
// as db.js and save-lib.js.
(function (root) {
  let host = null;
  let apiKey = null;
  const ANONYMOUS_ID = 'stash-user';
  let distinctId = ANONYMOUS_ID;

  function init(key, hostUrl) {
    if (!key) return; // not configured — capture() stays a silent no-op
    apiKey = key;
    host = (hostUrl || 'https://us.i.posthog.com').replace(/\/+$/, '');
  }

  // Attribute later events to the signed-in user. The id comes from the
  // session, never from config.js; null goes back to the anonymous id.
  function identify(userId) {
    distinctId = userId || ANONYMOUS_ID;
  }

  // `properties` is a plain object of event-specific context (e.g.
  // { source: 'manual', duplicate: false }). Never let analytics itself
  // throw or block the caller.
  function capture(event, properties) {
    // Every tracked event doubles as a StashLog breadcrumb (the "Recent
    // logs" a bug report ships — see web/logbuffer.js), independent of
    // whether PostHog is actually configured. Without this, a bug report
    // filed right after signing in / opening an article / archiving
    // something had no record of any of it — console.error was the only
    // thing logbuffer.js ever saw (issue #107).
    if (typeof console !== 'undefined' && console.info) {
      try { console.info('[event] ' + event, properties || {}); } catch (e) {}
    }
    if (!apiKey) return;
    const body = {
      api_key: apiKey,
      event,
      distinct_id: distinctId,
      properties: Object.assign({ $lib: 'stash-analytics-lite' }, properties),
      timestamp: new Date().toISOString(),
    };
    fetch(`${host}/capture/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {});
  }

  root.StashAnalytics = { init, identify, capture };

  // Self-init from config.js, which is always loaded first (see
  // index.html/save.html script order). No-ops if POSTHOG_API_KEY is blank.
  if (typeof CONFIG !== 'undefined' && CONFIG.POSTHOG_API_KEY) {
    init(CONFIG.POSTHOG_API_KEY, CONFIG.POSTHOG_HOST);
  }
})(typeof self !== 'undefined' ? self : this);
