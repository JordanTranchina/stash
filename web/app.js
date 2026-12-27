// Stash Web App
class StashApp {
  constructor() {
    this.supabase = null;
    this.user = null;
    this.realtimeChannel = null;
    this.authBootstrapped = false;
    this.currentView = 'all';
    this.currentSave = null;
    this.saves = [];
    this.offlinePrefetchInFlight = false;
    this.offlineContentPreloadInFlight = false;

    // List pagination. The list view only ever needs the metadata columns
    // below — never `content` (the full article body), which is fetched
    // separately per-article (see openReadingPane) so a big stash doesn't
    // mean downloading every article's text on every app open.
    this.PAGE_SIZE = 50;
    this.savesOffset = 0;
    this.hasMoreSaves = true;
    this.loadingMoreSaves = false;
    // search_saves() (see search()) returns its full result set in one call
    // rather than being range-paginated like loadSaves — infinite scroll is
    // suppressed while a search is active so it can't clobber the results
    // with a plain loadSaves() page.
    this.searchActive = false;
    this.SAVES_LIST_COLUMNS =
      'id, folder_id, url, title, excerpt, highlight, site_name, author, ' +
      'published_at, image_url, is_archived, is_favorite, read_at, ' +
      'read_percent, source, audio_url, word_count, created_at, updated_at';

    // How much gets preloaded (full article text, cached to IndexedDB) for
    // offline reading without the user opening every article first: saves
    // from the last 30 days, or the 100 most recently saved — whichever a
    // given save qualifies under.
    this.OFFLINE_PRELOAD_DAYS = 30;
    this.OFFLINE_PRELOAD_COUNT = 100;

    // Audio player state (reading-pane TTS)
    this.audio = null;
    this.isPlaying = false;
    // Article audio is made by a GitHub Actions run, which can't tell the app
    // that it failed. After this long without a result, offer a retry.
    // Longer than timeout-minutes in article-audio.yml.
    this.AUDIO_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
    this.AUDIO_POLL_INTERVAL_MS = 10 * 1000;
    this.audioPollTimer = null;

    // Persistent podcast player state (lives outside #saves-container so
    // switching views never destroys active playback)
    this.podcastAudio = null;
    this.currentPodcast = null;
    this.podcastPlaying = false;
    this.podcastEpisodes = [];
    this._podcastEpisodesById = new Map();
    this._expandedChapters = new Set();
    this._collapsedActiveChapters = new Set();
    this._lastPodcastPositionSaveAt = 0;
    this._pendingPodcastSeek = null;
    this.podcastSpeed = window.StashPodcastPlayer?.getPreferredSpeed?.() || 1;

    // Reading pane scroll-chrome state
    this.lastReadingScrollTop = 0;

    // Font size bounds (px) for article reading text
    this.FONT_SIZE_MIN = 14;
    this.FONT_SIZE_MAX = 24;
    this.FONT_SIZE_STEP = 1;
    this.FONT_SIZE_DEFAULT = 16;

    // In-app bug reporter (Settings entry point + "Report" on failure toasts).
    this.bugReporter = new BugReporter(this);

    // PWA install prompt (see bindEvents' "PWA: Install Prompt" section).
    // deferredPrompt holds the beforeinstallprompt event on browsers that
    // support it (Chrome/Edge/Android); pwaPromptSource records which UI
    // triggered the prompt, for the appinstalled analytics event.
    this.deferredPrompt = null;
    this.pwaPromptSource = null;

    this.init();
  }

  async init() {
    // Initialize Supabase
    this.supabase = window.supabase.createClient(
      CONFIG.SUPABASE_URL,
      CONFIG.SUPABASE_ANON_KEY
    );

    // Load theme preference
    this.loadTheme();

    // Load default font size preference
    this.loadFontSize();

    // Load the reading pane's own font-family preference (its theme swatch
    // is just another entry point onto the app-wide theme loaded above)
    this.loadReadingFontFamily();

    this.bindEvents();
    this.bugReporter.bindEvents();
    this.watchBottomBars();
    this.installErrorReporting();

    // Deep link (also used by the podcast show notes): ?report-bug=1 opens
    // the reporter straight away.
    if (new URLSearchParams(window.location.search).get('report-bug') === '1') {
      this.bugReporter.open();
    }

    // Everything that touches user data waits on a real session. getSession()
    // resolves from the persisted token before the listener fires, so a
    // returning user never sees the auth screen flash.
    const { data: { session } } = await this.supabase.auth.getSession();
    this.handleAuthChange(session);

    this.supabase.auth.onAuthStateChange((event, session) => {
      this.handleAuthChange(session);
    });

    // Independent of auth: the build stamp shows regardless of who's signed in.
    this.renderVersion();

    // Best-effort: reduces (does not guarantee) the odds the browser evicts
    // the offline image cache under storage pressure. Safe to ignore failure.
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
  }

  // Single entry point for every auth transition (initial load, sign in,
  // sign out, token refresh). TOKEN_REFRESHED fires on a timer with the same
  // user, so we only re-run the signed-in bootstrap when the user actually
  // changes -- otherwise the list would reload itself every hour.
  handleAuthChange(session) {
    // The Service Worker needs its own copy of the token to save shared links
    // while the app isn't open. db.js owns that store.
    if (session) {
      window.StashDB?.saveSession?.({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_at: session.expires_at,
        user_id: session.user.id,
      })?.catch(() => {});
    } else {
      window.StashDB?.clearSession?.()?.catch(() => {});
    }

    const previousUserId = this.user?.id || null;
    const nextUserId = session?.user?.id || null;
    if (this.authBootstrapped && previousUserId === nextUserId) return;
    this.authBootstrapped = true;

    if (session) {
      this.user = session.user;
      window.StashAnalytics?.identify?.(session.user.id);
      window.StashAnalytics?.capture('signed_in');
      this.showMainScreen();
      this.restoreLastPodcast();
      this.loadData();
      this.openDeepLinkSave();
      this.syncPendingShares();
      this.bugReporter.flushQueue();
      this.setupRealtime();
    } else {
      this.user = null;
      window.StashAnalytics?.capture('signed_out');
      window.StashAnalytics?.identify?.(null);
      this.teardownRealtime();
      this.dismissPodcastPlayer({ clearLast: false });
      this.saves = [];
      this.showAuthScreen();
    }
  }

  // Show the current build/version at the bottom of Settings. STASH_VERSION is
  // written by .github/workflows/version-bump.yml on every merge to main.
  renderVersion() {
    const el = document.getElementById('app-version');
    const v = window.STASH_VERSION;
    if (!el || !v) return;
    const parts = [];
    if (v.build) parts.push(`Build ${v.build}`);
    if (v.date) parts.push(`updated ${v.date}`);
    el.textContent = parts.join(' · ');
    if (v.commit) el.title = `commit ${v.commit}`;
  }

  // Surface uncaught errors with a one-tap path into the bug reporter. This is
  // additive to Sentry (sentry-init.js) and logbuffer.js — it just gives the
  // user the "this isn't my fault" button the moment something breaks. Throttled
  // so an error loop shows one toast, not a stack of them.
  installErrorReporting() {
    const offer = () => {
      const now = Date.now();
      if (this._lastErrorToast && now - this._lastErrorToast < 15000) return;
      this._lastErrorToast = now;
      this.showToast('Something went wrong. Try reloading the page.', {
        label: 'Report',
        onClick: () => this.bugReporter.open({ prefillError: true }),
      });
    };
    window.addEventListener('error', offer);
    window.addEventListener('unhandledrejection', offer);
  }

  // Theme Management
  // 'stash-theme' stores the user's choice: 'light', 'dark', or 'auto'
  // (follows the OS/browser color-scheme preference). The actually-applied
  // theme is always resolved to 'light' or 'dark' and written to
  // documentElement's data-theme attribute, which drives the CSS variables.
  loadTheme() {
    const choice = localStorage.getItem('stash-theme') || 'auto';
    this.applyTheme(choice);

    this.darkMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    this.darkMediaQuery.addEventListener('change', () => {
      if ((localStorage.getItem('stash-theme') || 'auto') === 'auto') {
        this.applyTheme('auto');
      }
    });
  }

  setTheme(choice) {
    localStorage.setItem('stash-theme', choice);
    this.applyTheme(choice);
    window.StashAnalytics?.capture('theme_changed', { theme: choice });
  }

  resolveTheme(choice) {
    if (choice === 'auto') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    return choice;
  }

  applyTheme(choice) {
    const effective = this.resolveTheme(choice);
    this.suppressTransitionsWhile(() => {
      document.documentElement.setAttribute('data-theme', effective);
    });
    this.updateThemeToggle(choice);
    this.updateThemeColorMeta(effective);
  }

  // A theme flip changes color/background/border/shadow on nearly every
  // element at once, and every transition on those properties (there are a
  // lot — see the transition rules throughout styles.css) fires together,
  // so the switch smears instead of snapping. Disables all transitions for
  // one frame around `change`, then restores them.
  suppressTransitionsWhile(change) {
    const style = document.createElement('style');
    style.textContent = '*, *::before, *::after { transition: none !important; }';
    document.head.appendChild(style);
    // Force a reflow so the no-transition rule above is actually in effect
    // before the change below runs.
    void document.body.offsetHeight;
    change();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => style.remove());
    });
  }

  // Keep these hex values in sync with the pre-paint inline script in
  // index.html's <head>, which sets the same meta tag before app.js loads.
  updateThemeColorMeta(theme) {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    const colors = { dark: '#111827', sepia: '#f4ecd8' };
    meta.setAttribute('content', colors[theme] || '#ffffff');
  }

  // Font Size Management (applies to article reading text app-wide)
  // 'stash-font-size-default' is the app-wide default set from Settings.
  // 'stash-font-size' is the currently active reading size, which can be
  // bumped up/down from the reading pane without changing the default.
  loadFontSize() {
    // Migrate from the old single-value scheme (pre-reset-button), where
    // 'stash-font-size' doubled as both the default and the current size.
    if (localStorage.getItem('stash-font-size-default') === null) {
      const legacy = parseInt(localStorage.getItem('stash-font-size'), 10);
      localStorage.setItem('stash-font-size-default', Number.isFinite(legacy) ? legacy : this.FONT_SIZE_DEFAULT);
    }

    const defaultSize = this.getDefaultFontSize();
    const valueEl = document.getElementById('settings-font-size-value');
    if (valueEl) valueEl.textContent = `${defaultSize}px`;

    this.applyCurrentFontSize(this.getCurrentFontSize());
  }

  clampFontSize(size) {
    return Math.min(this.FONT_SIZE_MAX, Math.max(this.FONT_SIZE_MIN, size));
  }

  getDefaultFontSize() {
    const saved = parseInt(localStorage.getItem('stash-font-size-default'), 10);
    return this.clampFontSize(Number.isFinite(saved) ? saved : this.FONT_SIZE_DEFAULT);
  }

  getCurrentFontSize() {
    const saved = parseInt(localStorage.getItem('stash-font-size'), 10);
    return this.clampFontSize(Number.isFinite(saved) ? saved : this.getDefaultFontSize());
  }

  // Applies the currently active reading size (footer +/- and reset act on this)
  applyCurrentFontSize(size) {
    const clamped = this.clampFontSize(size);
    document.documentElement.style.setProperty('--reading-font-size', `${clamped}px`);
    localStorage.setItem('stash-font-size', clamped);

    const valueEl = document.getElementById('reading-font-size-value');
    if (valueEl) valueEl.textContent = clamped;

    const resetBtn = document.getElementById('reading-font-reset-btn');
    if (resetBtn) resetBtn.disabled = clamped === this.getDefaultFontSize();
  }

  adjustFontSize(delta) {
    this.applyCurrentFontSize(this.getCurrentFontSize() + delta);
  }

  resetFontSize() {
    this.applyCurrentFontSize(this.getDefaultFontSize());
  }

  // Sets the app-wide default (Settings stepper); also applies immediately
  // as the current reading size so Settings changes take effect right away.
  setDefaultFontSize(size) {
    const clamped = this.clampFontSize(size);
    localStorage.setItem('stash-font-size-default', clamped);

    const valueEl = document.getElementById('settings-font-size-value');
    if (valueEl) valueEl.textContent = `${clamped}px`;

    this.applyCurrentFontSize(clamped);
  }

  adjustDefaultFontSize(delta) {
    this.setDefaultFontSize(this.getDefaultFontSize() + delta);
  }

  // The Settings toggle and the reading view's own Theme control (in the
  // "Aa" popover) are two entry points onto the same app-wide setting, so
  // both live under this one selector and stay in sync with each other.
  updateThemeToggle(choice) {
    document.querySelectorAll('#theme-segmented .theme-segment-btn, #reading-theme-segmented .theme-segment-btn').forEach(btn => {
      const isActive = btn.dataset.themeChoice === choice;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-checked', String(isActive));
    });
  }

  // Reading-view font family: scoped to the reading pane only, unlike the
  // Theme control above.
  loadReadingFontFamily() {
    this.applyReadingFontFamily(localStorage.getItem('stash-reading-font-family') || 'sans');
  }

  setReadingFontFamily(choice) {
    localStorage.setItem('stash-reading-font-family', choice);
    this.applyReadingFontFamily(choice);
    window.StashAnalytics?.capture('reading_font_family_changed', { font: choice });
  }

  applyReadingFontFamily(choice) {
    // The stacks themselves live in styles.css, so the Font control's buttons
    // can be set in the same faces they select.
    const FONT_STACKS = {
      serif: 'var(--font-serif)',
      'new-yorker': 'var(--font-new-yorker)',
    };
    const stack = FONT_STACKS[choice] || 'var(--font-sans)';
    document.documentElement.style.setProperty('--reading-font-family', stack);

    document.querySelectorAll('#reading-font-family-segmented .theme-segment-btn').forEach(btn => {
      const isActive = btn.dataset.readingFontChoice === choice;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-checked', String(isActive));
    });
  }

  toggleReadingStylePopover(show) {
    const btn = document.getElementById('reading-style-btn');
    const popover = document.getElementById('reading-style-popover');
    const backdrop = document.getElementById('reading-style-backdrop');
    if (!btn || !popover) return;
    const next = show ?? popover.classList.contains('hidden');
    popover.classList.toggle('hidden', !next);
    backdrop?.classList.toggle('hidden', !next);
    btn.setAttribute('aria-expanded', String(next));
  }

  bindEvents() {
    // Every lookup below is optional-chained: a single renamed/missing element
    // ID used to throw here and abort the rest of bindEvents (and init()
    // itself, since it isn't wrapped in try/catch) — see STASH-2/STASH-7.
    // Auth form
    document.getElementById('auth-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.signIn();
    });

    document.getElementById('signup-btn')?.addEventListener('click', () => {
      this.signUp();
    });

    document.getElementById('google-signin-btn')?.addEventListener('click', () => {
      this.signInWithGoogle();
    });

    document.getElementById('signout-btn')?.addEventListener('click', () => {
      this.signOut();
    });

    // Retry button on the "couldn't load your saves" error state (see loadSaves)
    document.getElementById('load-error-retry-btn')?.addEventListener('click', () => {
      this.loadSaves();
    });

    // Bottom tab bar navigation
    document.querySelectorAll('.bottom-nav-item[data-view]').forEach(item => {
      item.addEventListener('click', (e) => {
        e.preventDefault();
        const view = item.dataset.view;
        this.setView(view);
      });
    });

    // Stats (opened from within Settings)
    document.getElementById('view-stats-btn')?.addEventListener('click', () => {
      this.showStats();
    });

    // Hide articles with no body text (Settings → Article List)
    const hideNoContentToggle = document.getElementById('hide-no-content-toggle');
    if (hideNoContentToggle) {
      hideNoContentToggle.checked = this.getHideNoContentEnabled();
      hideNoContentToggle.addEventListener('change', (e) => {
        localStorage.setItem('stash-hide-no-content', e.target.checked ? '1' : '0');
        if (this.currentView === 'all' || this.currentView === 'archived') this.loadSaves();
      });
    }

    // Search
    let searchTimeout;
    document.getElementById('search-input')?.addEventListener('input', (e) => {
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(() => {
        this.search(e.target.value);
      }, 300);
    });

    // Sort
    document.getElementById('sort-select')?.addEventListener('change', (e) => {
      window.StashAnalytics?.capture('sort_changed', { sort: e.target.value, view: this.currentView });
      this.loadSaves();
    });

    // Infinite scroll: load the next page of saves once the user nears the
    // bottom of the list. Only "all"/"archived" are paginated (podcasts and
    // settings don't use #saves-container).
    const contentScroll = document.getElementById('content-scroll');
    if (contentScroll) {
      const NEAR_BOTTOM_PX = 600;
      contentScroll.addEventListener('scroll', () => {
        if (this.currentView !== 'all' && this.currentView !== 'archived') return;
        if (this.searchActive) return;
        const remaining = contentScroll.scrollHeight - contentScroll.scrollTop - contentScroll.clientHeight;
        if (remaining < NEAR_BOTTOM_PX) this.loadMoreSaves();
      });
    }

    // Opening a save: one delegated listener on the container instead of a
    // listener per card (renderSaves() used to attach/detach these on every
    // render, which added up across a large, frequently-re-rendered list).
    document.getElementById('saves-container')?.addEventListener('click', (e) => {
      const card = e.target.closest('.save-card');
      if (!card) return;
      // Cards are real <a href="?open=..."> links now (keyboard + Cmd/Ctrl/
      // middle-click support) but a plain click still opens in the in-page
      // reading pane instead of navigating — only hijack the plain case.
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const swipeEl = card.closest('.save-card-swipe');
      if (swipeEl && swipeEl._suppressClick) return;
      e.preventDefault();
      const save = this._savesById?.get(card.dataset.id);
      if (save) this.openReadingPane(save);
    });

    // Reading pane
    document.getElementById('close-reading-btn')?.addEventListener('click', () => {
      this.closeReadingPane();
    });

    // Android back gesture / browser back button: close the reading pane
    // instead of letting it fall through and exit the app.
    window.addEventListener('popstate', () => {
      const pane = document.getElementById('reading-pane');
      if (pane && pane.classList.contains('open')) {
        this.closeReadingPane({ fromPopState: true });
      }
    });

    document.getElementById('archive-btn')?.addEventListener('click', () => {
      this.toggleArchive();
    });

    // Theme selection (Light / Dark / Auto)
    // Theme selection: the Settings toggle and the reading view's own Theme
    // control both set the same app-wide theme (see updateThemeToggle).
    document.querySelectorAll('#theme-segmented .theme-segment-btn, #reading-theme-segmented .theme-segment-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this.setTheme(btn.dataset.themeChoice);
      });
    });

    // Reading-view display options popover ("Aa" trigger in the footer)
    document.getElementById('reading-style-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleReadingStylePopover();
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest?.('.reading-style-btn, .reading-style-popover')) {
        this.toggleReadingStylePopover(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      // Close the innermost thing open: the display-options popover first,
      // then the reading pane itself. (Modals have their own Escape handling
      // via openModal(), which stops the event before it gets here.)
      const popover = document.getElementById('reading-style-popover');
      if (popover && !popover.classList.contains('hidden')) {
        this.toggleReadingStylePopover(false);
        return;
      }
      const pane = document.getElementById('reading-pane');
      if (pane && pane.classList.contains('open')) {
        this.closeReadingPane();
      }
    });

    document.querySelectorAll('#reading-font-family-segmented .theme-segment-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this.setReadingFontFamily(btn.dataset.readingFontChoice);
      });
    });

    // Font size controls (reading pane footer + Settings default)
    document.getElementById('reading-font-decrease-btn')?.addEventListener('click', () => {
      this.adjustFontSize(-this.FONT_SIZE_STEP);
    });
    document.getElementById('reading-font-increase-btn')?.addEventListener('click', () => {
      this.adjustFontSize(this.FONT_SIZE_STEP);
    });
    document.getElementById('reading-font-reset-btn')?.addEventListener('click', () => {
      this.resetFontSize();
    });
    document.getElementById('settings-font-decrease-btn')?.addEventListener('click', () => {
      this.adjustDefaultFontSize(-this.FONT_SIZE_STEP);
    });
    document.getElementById('settings-font-increase-btn')?.addEventListener('click', () => {
      this.adjustDefaultFontSize(this.FONT_SIZE_STEP);
    });

    // Reading progress bar + hide reader chrome while scrolling down
    const readingContent = document.getElementById('reading-content');
    if (readingContent) {
      readingContent.addEventListener('scroll', () => {
        this.updateReadingProgress();
        this.updateReadingChromeVisibility();
      });
    }

    // Audio player controls
    document.getElementById('audio-play-btn')?.addEventListener('click', () => {
      this.toggleAudioPlayback();
    });

    document.getElementById('audio-request-btn')?.addEventListener('click', () => {
      this.requestArticleAudio();
    });

    document.getElementById('audio-speed')?.addEventListener('change', (e) => {
      if (this.audio) {
        this.audio.playbackRate = parseFloat(e.target.value);
      }
    });

    document.getElementById('audio-progress-bar')?.addEventListener('click', (e) => {
      if (this.audio && this.audio.duration) {
        const rect = e.target.getBoundingClientRect();
        const percent = (e.clientX - rect.left) / rect.width;
        this.audio.currentTime = percent * this.audio.duration;
      }
    });

    // Persistent podcast mini-player & episode card controls
    this.bindPodcastEvents();

    // Podcast Settings Modal (host personalities)
    const podcastModal = document.getElementById('podcast-modal');

    document.getElementById('podcast-settings-btn')?.addEventListener('click', () => {
      this.showPodcastModal();
    });
    podcastModal?.querySelector('.modal-overlay')?.addEventListener('click', () => {
      this.hidePodcastModal();
    });
    podcastModal?.querySelector('.modal-close-btn')?.addEventListener('click', () => {
      this.hidePodcastModal();
    });
    document.getElementById('podcast-cancel-btn')?.addEventListener('click', () => {
      this.hidePodcastModal();
    });
    document.getElementById('podcast-save-btn')?.addEventListener('click', () => {
      this.savePodcastPreferences();
    });

    // Share Sheet Setup Modal (iOS Shortcut save token)
    const shareTokenModal = document.getElementById('share-token-modal');

    document.getElementById('share-token-settings-btn')?.addEventListener('click', () => {
      this.showShareTokenModal();
    });
    shareTokenModal?.querySelector('.modal-overlay')?.addEventListener('click', () => {
      this.hideShareTokenModal();
    });
    shareTokenModal?.querySelector('.modal-close-btn')?.addEventListener('click', () => {
      this.hideShareTokenModal();
    });
    document.getElementById('share-token-done-btn')?.addEventListener('click', () => {
      this.hideShareTokenModal();
    });
    document.getElementById('share-token-copy-btn')?.addEventListener('click', () => {
      this.copySaveToken();
    });
    document.getElementById('share-token-regenerate-btn')?.addEventListener('click', () => {
      this.promptRegenerateSaveToken();
    });
    document.getElementById('share-token-regenerate-cancel-btn')?.addEventListener('click', () => {
      this.cancelRegenerateSaveToken();
    });
    document.getElementById('share-token-regenerate-confirm-btn')?.addEventListener('click', () => {
      this.regenerateSaveToken();
    });

    // Invite Friends Modal (adds a friend to the sign-up allowlist)
    const inviteModal = document.getElementById('invite-modal');

    document.getElementById('invite-settings-btn')?.addEventListener('click', () => {
      this.showInviteModal();
    });
    inviteModal?.querySelector('.modal-overlay')?.addEventListener('click', () => {
      this.hideInviteModal();
    });
    inviteModal?.querySelector('.modal-close-btn')?.addEventListener('click', () => {
      this.hideInviteModal();
    });
    document.getElementById('invite-done-btn')?.addEventListener('click', () => {
      this.hideInviteModal();
    });
    document.getElementById('invite-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.sendInvite();
    });

    // Add URL Modal (manually ingest a single link)
    const addUrlModal = document.getElementById('add-url-modal');

    document.getElementById('header-add-btn')?.addEventListener('click', () => {
      this.showAddUrlModal();
    });

    // Report a bug — always-visible header button, on every view.
    document.getElementById('header-bug-btn')?.addEventListener('click', () => {
      this.bugReporter.open();
    });
    addUrlModal?.querySelector('.modal-overlay')?.addEventListener('click', () => {
      this.hideAddUrlModal();
    });
    addUrlModal?.querySelector('.modal-close-btn')?.addEventListener('click', () => {
      this.hideAddUrlModal();
    });
    document.getElementById('add-url-cancel-btn')?.addEventListener('click', () => {
      this.hideAddUrlModal();
    });
    document.getElementById('add-url-save-btn')?.addEventListener('click', () => {
      this.saveUrlManually();
    });
    document.getElementById('add-url-paste-btn')?.addEventListener('click', () => {
      this.pasteUrlFromClipboard();
    });
    // Native paste (long-press / Ctrl+V) doesn't go through the button above,
    // but people often paste a whole forwarded message rather than a bare
    // link — detect the URL inside it the same way.
    document.getElementById('add-url-url')?.addEventListener('paste', (e) => {
      const pasted = (e.clipboardData || window.clipboardData).getData('text');
      const detected = window.StashSave.extractUrlFromText(pasted);
      if (detected && detected !== pasted.trim()) {
        e.preventDefault();
        e.target.value = detected;
      }
    });

    // Import Articles Modal (CSV from other read-it-later services)
    const importModal = document.getElementById('import-modal');

    document.getElementById('import-settings-btn')?.addEventListener('click', () => {
      this.showImportModal();
    });
    importModal?.querySelector('.modal-overlay')?.addEventListener('click', () => {
      this.hideImportModal();
    });
    importModal?.querySelector('.modal-close-btn')?.addEventListener('click', () => {
      this.hideImportModal();
    });
    document.getElementById('import-cancel-btn')?.addEventListener('click', () => {
      this.handleImportCancel();
    });
    document.getElementById('import-file')?.addEventListener('change', (e) => {
      this.handleImportFile(e.target.files[0]);
    });
    document.getElementById('import-start-btn')?.addEventListener('click', () => {
      this.runImport();
    });

    // PWA: Online/Offline Status
    window.addEventListener('online', () => this.updateOnlineStatus());
    window.addEventListener('offline', () => this.updateOnlineStatus());

    // PWA: Install Prompt
    //
    // The Settings row is always visible (unless the app is already
    // installed) so there's always a way in, even on browsers like Safari
    // that never fire beforeinstallprompt: promptInstall() falls back to a
    // manual instructions modal there. The Home toast (maybeShowInstallToast,
    // called from showMainScreen) offers the same action for the first few
    // app opens.
    const installBtn = document.getElementById('install-app-settings-btn');
    const installModal = document.getElementById('install-app-modal');
    const installRow = document.querySelector('.install-app-row');
    const installTooltip = document.getElementById('install-app-tooltip');
    const installInfoBtn = document.getElementById('install-app-info-btn');

    if (this.isStandalone()) {
      installRow?.classList.add('hidden');
      installTooltip?.classList.add('hidden');
    }

    // "What is a PWA?" tooltip — hover shows it (desktop), a tap toggles
    // it and keeps it open until dismissed (touch, where hover doesn't
    // exist). A tap outside closes a pinned-open tooltip.
    let installTooltipPinned = false;
    const showInstallTooltip = () => {
      installTooltip?.classList.remove('hidden');
      installInfoBtn?.setAttribute('aria-expanded', 'true');
    };
    const hideInstallTooltip = () => {
      installTooltip?.classList.add('hidden');
      installInfoBtn?.setAttribute('aria-expanded', 'false');
    };
    installInfoBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      installTooltipPinned = !installTooltipPinned;
      if (installTooltipPinned) {
        window.StashAnalytics?.capture('pwa_info_tooltip_opened');
        showInstallTooltip();
      } else {
        hideInstallTooltip();
      }
    });
    installInfoBtn?.addEventListener('mouseenter', () => showInstallTooltip());
    installInfoBtn?.addEventListener('mouseleave', () => {
      if (!installTooltipPinned) hideInstallTooltip();
    });
    document.addEventListener('click', (e) => {
      if (installTooltipPinned && e.target !== installInfoBtn && !installInfoBtn?.contains(e.target)) {
        installTooltipPinned = false;
        hideInstallTooltip();
      }
    });

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredPrompt = e;
    });

    installBtn?.addEventListener('click', () => {
      window.StashAnalytics?.capture('pwa_install_settings_clicked');
      this.promptInstall('settings');
    });

    installModal?.querySelector('.modal-overlay')?.addEventListener('click', () => {
      this.hideInstallInstructionsModal();
    });
    installModal?.querySelector('.modal-close-btn')?.addEventListener('click', () => {
      this.hideInstallInstructionsModal();
    });

    document.getElementById('install-toast-install-btn')?.addEventListener('click', () => {
      window.StashAnalytics?.capture('pwa_install_toast_clicked');
      localStorage.setItem('stash-pwa-toast-dismissed', '1');
      this.hideInstallToast();
      this.promptInstall('toast');
    });
    document.getElementById('install-toast-close-btn')?.addEventListener('click', () => {
      window.StashAnalytics?.capture('pwa_install_toast_dismissed');
      localStorage.setItem('stash-pwa-toast-dismissed', '1');
      this.hideInstallToast();
    });

    window.addEventListener('appinstalled', () => {
      installRow?.classList.add('hidden');
      installTooltip?.classList.add('hidden');
      this.hideInstallToast();
      localStorage.setItem('stash-pwa-toast-dismissed', '1');
      window.StashAnalytics?.capture('pwa_installed', { source: this.pwaPromptSource || 'unknown' });
      this.deferredPrompt = null;
    });
  }

  // True once installed and running standalone (Android/desktop Chrome
  // report this via the display-mode media query; iOS Safari instead sets
  // navigator.standalone, which doesn't exist on other browsers).
  isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  isIOS() {
    const ua = navigator.userAgent;
    // iPadOS 13+ reports a desktop Mac UA by default; check touch points to distinguish from macOS.
    const isIPadOS = (navigator.platform === 'MacIntel' || /Macintosh/.test(ua)) && navigator.maxTouchPoints > 1;
    return (/iPad|iPhone|iPod/.test(ua) || isIPadOS) && !window.MSStream;
  }

  // Shared by the Settings row and the Home toast. Uses the native
  // beforeinstallprompt flow when available (Chrome/Edge/Android); otherwise
  // falls back to a manual instructions modal, since Safari and Firefox
  // don't expose a JS API to trigger install at all — there is no way to
  // make those browsers install programmatically, only to show someone
  // where the button already lives in their browser's own UI.
  promptInstall(source) {
    if (this.deferredPrompt) {
      this.pwaPromptSource = source;
      const prompt = this.deferredPrompt;
      this.deferredPrompt = null;
      try {
        prompt.prompt();
        prompt.userChoice.then((choiceResult) => {
          window.StashAnalytics?.capture('pwa_install_prompted', { source, outcome: choiceResult?.outcome });
        }).catch(() => {});
      } catch (err) {
        console.warn('PWA install prompt failed:', err);
        const platform = this.detectInstallPlatform();
        window.StashAnalytics?.capture('pwa_install_instructions_shown', { source, platform });
        this.showInstallInstructionsModal(platform);
      }
    } else {
      const platform = this.detectInstallPlatform();
      window.StashAnalytics?.capture('pwa_install_instructions_shown', { source, platform });
      this.showInstallInstructionsModal(platform);
    }
  }

  // Best-effort browser/OS sniffing so the fallback instructions modal can
  // point at the right menu instead of a generic "check your browser
  // menu" — that's the whole reason it needed clearing up (issue: too
  // vague to follow). Falls back to the closest desktop-Chromium case for
  // anything unrecognized, since that covers the largest share of
  // browsers that support installing at all.
  detectInstallPlatform() {
    const ua = navigator.userAgent;
    const isIOSDevice = this.isIOS();
    const isAndroid = /Android/.test(ua);
    const isMac = /Macintosh/.test(ua) && !isIOSDevice;
    // "Safari" also matches inside Chrome/Firefox/Edge's UA strings, so
    // Safari proper is whatever's left after ruling those out.
    const isSafari = /Safari/.test(ua) && !/Chrome|CriOS|FxiOS|EdgiOS|OPiOS|OPR/.test(ua);
    const isFirefox = /Firefox/.test(ua) && !/FxiOS/.test(ua);

    if (isIOSDevice) return isSafari ? 'ios-safari' : 'ios-other';
    if (isAndroid) return isFirefox ? 'android-firefox' : 'android-chrome';
    if (isMac && isSafari) return 'mac-safari';
    if (isFirefox) return 'desktop-firefox';
    return 'desktop-chrome';
  }

  // Small stroke-icon set used inline in the install steps below — same
  // stroke-width-2 style as the rest of the app's SVGs.
  installStepIcon(name) {
    const icons = {
      share:
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3"></path><path d="M8 7l4-4 4 4"></path><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7"></path></svg>',
      menu:
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="1"></circle><circle cx="12" cy="12" r="1"></circle><circle cx="12" cy="19" r="1"></circle></svg>',
      home:
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"></rect><line x1="12" y1="8" x2="12" y2="16"></line><line x1="8" y1="12" x2="16" y2="12"></line></svg>',
      desktop:
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line></svg>',
    };
    return icons[name] || '';
  }

  // One entry per detectInstallPlatform() result: an optional caveat
  // (shown above the steps, e.g. "you'll need Safari for this") and the
  // steps themselves. Steps are plain text — no bold/links — since this
  // renders through textContent, not innerHTML.
  getInstallSteps(platform) {
    const steps = (...list) => list.map(([icon, text]) => ({ icon, text }));
    switch (platform) {
      case 'ios-safari':
        return {
          steps: steps(
            ['share', 'Tap the Share button — the square with an arrow in your toolbar (bottom on iPhone, top on iPad).'],
            ['home', 'Scroll down and tap "Add to Home Screen."'],
            [null, 'Tap "Add" in the top right corner.']
          ),
        };
      case 'ios-other':
        return {
          note: 'On an iPhone or iPad, only Safari can install apps.',
          steps: steps(
            [null, 'Open this page in Safari.'],
            ['share', 'Tap the Share button — the square with an arrow in your toolbar.'],
            ['home', 'Tap "Add to Home Screen," then tap "Add."']
          ),
        };
      case 'android-firefox':
        return {
          steps: steps(
            ['menu', 'Tap the menu button (three dots) in the top right.'],
            ['home', 'Tap "Install."']
          ),
        };
      case 'android-chrome':
        return {
          steps: steps(
            ['menu', 'Tap the menu button (three dots) in the top right.'],
            ['home', 'Tap "Install app" or "Add to Home screen."'],
            [null, 'Tap "Install" to confirm.']
          ),
        };
      case 'mac-safari':
        return {
          steps: steps(
            [null, 'Click "File" in the menu bar at the top of the screen.'],
            ['desktop', 'Click "Add to Dock."']
          ),
        };
      case 'desktop-firefox':
        return {
          note: "Firefox on a computer can't install apps yet. Open this page in Chrome, Edge, or Safari instead.",
          steps: [],
        };
      case 'desktop-chrome':
      default:
        return {
          steps: steps(
            ['desktop', 'Look for the install icon in your address bar — a small screen with a down arrow.'],
            [null, 'Click it, then click "Install."'],
            [null, 'No icon there? Open the menu (three dots) and click "Install Stash…" instead.']
          ),
        };
    }
  }

  showInstallInstructionsModal(platform) {
    const { note, steps } = this.getInstallSteps(platform || this.detectInstallPlatform());

    const noteEl = document.getElementById('install-app-instructions');
    noteEl.textContent = note || '';
    noteEl.classList.toggle('hidden', !note);

    const stepsEl = document.getElementById('install-app-steps');
    stepsEl.innerHTML = '';
    for (const step of steps) {
      const li = document.createElement('li');
      if (step.icon) {
        const iconSpan = document.createElement('span');
        iconSpan.className = 'install-step-icon';
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.innerHTML = this.installStepIcon(step.icon);
        li.appendChild(iconSpan);
      } else {
        li.classList.add('install-step-no-icon');
      }
      const textSpan = document.createElement('span');
      textSpan.textContent = step.text;
      li.appendChild(textSpan);
      stepsEl.appendChild(li);
    }
    stepsEl.classList.toggle('hidden', steps.length === 0);

    this.openModal(document.getElementById('install-app-modal'), {
      onClose: () => this.hideInstallInstructionsModal(),
    });
  }

  hideInstallInstructionsModal() {
    this.closeModal(document.getElementById('install-app-modal'));
  }

  // Home toast nudging the user to install, for the first few app opens
  // only. Called from showMainScreen(). Skipped entirely once installed, or
  // once the user has installed/dismissed it (stash-pwa-toast-dismissed).
  maybeShowInstallToast() {
    if (this.isStandalone()) return;
    if (this.currentView !== 'all') return;
    if (localStorage.getItem('stash-pwa-toast-dismissed') === '1') return;

    const MAX_SHOWN = 3;
    const shownCount = parseInt(localStorage.getItem('stash-pwa-toast-count') || '0', 10);
    if (shownCount >= MAX_SHOWN) return;

    const toast = document.getElementById('install-toast');
    if (!toast) return;
    localStorage.setItem('stash-pwa-toast-count', String(shownCount + 1));
    toast.classList.remove('hidden');
    this.syncBottomBarHeights();
    window.StashAnalytics?.capture('pwa_install_toast_shown', { count: shownCount + 1 });
  }

  hideInstallToast() {
    document.getElementById('install-toast')?.classList.add('hidden');
    this.syncBottomBarHeights();
  }

  // The install banner stacks on top of the bottom tab bar, and the list
  // needs room for both. Measure the real heights into CSS variables
  // (--bottom-nav-height, --install-banner-height) instead of hard-coding
  // them in styles.css: a hard-coded 60px drifted from the tab bar's real
  // ~71px and the banner ended up over the active tab's chip.
  syncBottomBarHeights() {
    const root = document.documentElement.style;
    const nav = document.querySelector('.bottom-nav');
    const banner = document.getElementById('install-toast');
    const miniPlayer = document.getElementById('podcast-mini-player');
    root.setProperty('--bottom-nav-height', `${nav?.offsetHeight || 0}px`);
    const bannerShown = banner && !banner.classList.contains('hidden');
    root.setProperty('--install-banner-height', `${bannerShown ? banner.offsetHeight : 0}px`);
    const miniShown = miniPlayer && !miniPlayer.classList.contains('hidden');
    root.setProperty('--mini-player-height', `${miniShown ? miniPlayer.offsetHeight : 0}px`);
  }

  watchBottomBars() {
    this.syncBottomBarHeights();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => this.syncBottomBarHeights());
    const nav = document.querySelector('.bottom-nav');
    const banner = document.getElementById('install-toast');
    const miniPlayer = document.getElementById('podcast-mini-player');
    if (nav) observer.observe(nav);
    if (banner) observer.observe(banner);
    if (miniPlayer) observer.observe(miniPlayer);
  }

  setupRealtime() {
    if (this.realtimeChannel) return;

    this.realtimeChannel = this.supabase
      .channel('public:saves')
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'saves' }, (payload) => {
        const updatedSave = payload.new;
        
        // Update local data
        const index = this.saves.findIndex(s => s.id === updatedSave.id);
        if (index !== -1) {
          this.saves[index] = updatedSave;
          
          // If this save is currently open in reading pane, refresh it
          if (this.currentSave && this.currentSave.id === updatedSave.id) {
            // Only refresh if audio_url changed (avoid unnecessary re-renders)
            if (this.currentSave.audio_url !== updatedSave.audio_url) {
              this.applyArticleAudio(this.currentSave, updatedSave.audio_url);
            }
          }
          
          // Update list view card if visible (e.g. remove "Generating..." or update title)
          // For simplicity, we'll just re-render the list if it's the current view
          if (this.currentView === 'all' || this.currentView === 'articles') {
            this.renderSaves();
          }
        }
      })
      .subscribe();
  }

  teardownRealtime() {
    if (!this.realtimeChannel) return;
    this.supabase.removeChannel(this.realtimeChannel);
    this.realtimeChannel = null;
  }

  showAuthScreen() {
    document.getElementById('auth-screen').classList.remove('hidden');
    document.getElementById('main-screen').classList.add('hidden');
  }

  showMainScreen() {
    document.getElementById('auth-screen').classList.add('hidden');
    document.getElementById('main-screen').classList.remove('hidden');
    // Deep link: the browser extension's settings cog opens the app at
    // #settings and expects to land on the Settings view.
    if (window.location.hash === '#settings') {
      this.setView('settings');
    }
    this.maybeShowInstallToast();
  }

  async signIn() {
    const email = document.getElementById('email').value;
    const password = document.getElementById('password').value;
    const errorEl = document.getElementById('auth-error');
    const btn = document.getElementById('signin-btn');

    btn.disabled = true;
    btn.textContent = 'Signing in...';
    errorEl.textContent = '';

    const { error } = await this.supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      errorEl.textContent = error.message;
    }

    btn.disabled = false;
    btn.textContent = 'Sign In';
  }

  async signUp() {
    const email = document.getElementById('email').value;
    const password = document.getElementById('password').value;
    const errorEl = document.getElementById('auth-error');
    const messageEl = document.getElementById('auth-message');
    const btn = document.getElementById('signup-btn');

    if (!email || !password) {
      errorEl.textContent = 'Please enter email and password';
      return;
    }

    if (password.length < 6) {
      errorEl.textContent = 'Password must be at least 6 characters';
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Creating account...';
    errorEl.textContent = '';
    messageEl.textContent = '';

    const { error } = await this.supabase.auth.signUp({
      email,
      password,
    });

    if (error) {
      // The invite allowlist trigger raises its own human-readable message;
      // surface just that sentence instead of the Postgres wrapper around it.
      const inviteMatch = error.message.match(/[^.:]*invite-only[^.]*\.?/i);
      errorEl.textContent = inviteMatch ? inviteMatch[0].trim() : error.message;
    } else {
      messageEl.textContent = 'Check your email to confirm your account!';
    }

    btn.disabled = false;
    btn.textContent = 'Create Account';
  }

  async signInWithGoogle() {
    const errorEl = document.getElementById('auth-error');
    errorEl.textContent = '';

    const { error } = await this.supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin },
    });

    if (error) {
      errorEl.textContent = error.message;
    }
  }

  async signOut() {
    // Notify browser extension (if running via content script) to sign out as well
    try {
      window.postMessage({ type: 'stash:signOut' }, '*');
    } catch (_) {}
    // No screen swap here -- onAuthStateChange fires with a null session and
    // handleAuthChange tears everything down in one place.
    await this.supabase.auth.signOut();
  }

  // The scraper Edge Function derives the owner from the JWT, so every save
  // needs the live access token rather than a user_id in the payload.
  async getAccessToken() {
    const { data: { session } } = await this.supabase.auth.getSession();
    return session?.access_token;
  }

  async loadData() {
    await this.loadSaves();
  }

  // Deep link from the extension's save toast ("Open" button): ?open=<save id>
  // jumps straight into that article's reading pane instead of the list.
  async openDeepLinkSave() {
    const id = new URLSearchParams(window.location.search).get('open');
    if (!id) return;

    // Strip the param immediately so a reload or share of the URL doesn't
    // reopen the same article.
    const url = new URL(window.location.href);
    url.searchParams.delete('open');
    history.replaceState({}, '', url);

    try {
      const { data, error } = await this.supabase
        .from('saves')
        .select(this.SAVES_LIST_COLUMNS)
        .eq('id', id)
        .single();
      if (error || !data) return;
      this.openReadingPane(data);
    } catch (e) {
      // Deep link failing silently just leaves the list open — not worth
      // surfacing as an error toast.
    }
  }

  // Filter + sort cached saves to match what the server query would return
  // for the current view and sort selection. Used to render the offline cache
  // instantly without flashing the wrong items/order before the fresh fetch.
  filterAndSortSaves(saves) {
    if (!saves || saves.length === 0) return [];

    const wantArchived = this.currentView === 'archived';
    let filtered = saves.filter(s => !!s.is_archived === wantArchived);
    if (this.getHideNoContentEnabled()) {
      filtered = filtered.filter(s => !!this.wordCount(s));
    }

    const sortValue = document.getElementById('sort-select').value;
    const [column, direction] = sortValue.split('.');
    const ascending = direction === 'asc';

    return filtered.sort((a, b) => {
      const av = a[column];
      const bv = b[column];
      let cmp;
      if (column === 'created_at') {
        cmp = new Date(av || 0) - new Date(bv || 0);
      } else {
        cmp = String(av || '').localeCompare(String(bv || ''));
      }
      return ascending ? cmp : -cmp;
    });
  }

  // Loads one page of the current view (`reset: true`, the default) or the
  // next page onto the end of the current list (`reset: false`, see
  // loadMoreSaves). The list only ever needs metadata — SAVES_LIST_COLUMNS
  // deliberately leaves out `content` (the full article body), which can be
  // megabytes across a large stash and is fetched per-article instead (see
  // openReadingPane / preloadOfflineArticles).
  async loadSaves({ reset = true } = {}) {
    const container = document.getElementById('saves-container');
    const loading = document.getElementById('loading');
    const loadingMore = document.getElementById('loading-more');
    const empty = document.getElementById('empty-state');
    const loadError = document.getElementById('load-error-state');

    if (reset) {
      this.savesOffset = 0;
      this.hasMoreSaves = true;
      this.searchActive = false;
      loadError.classList.add('hidden');

      // OFFLINE: Load from IndexedDB first for instant render.
      // getArticles() returns the raw cache (all cached metadata, keyed/
      // ordered by id), so we must apply the same view filter + sort the
      // server query uses. Otherwise the first paint flashes archived items
      // in id order before the fresh server response replaces it with the
      // correct, ordered list. The cache can hold more than one page's worth
      // from earlier sessions; the first fresh page below intentionally
      // replaces it with just the current page, so scrolling further re-pages
      // from the server exactly like a first-ever load would.
      const cachedSaves = await window.StashDB.getArticles();
      const visibleCached = this.filterAndSortSaves(cachedSaves);
      if (visibleCached.length > 0) {
        this.saves = visibleCached;
        this.renderSaves();
      } else {
        // Only show spinner if we have NO data to show for this view
        loading.classList.remove('hidden');
      }
    } else {
      if (loadingMore) loadingMore.classList.remove('hidden');
    }

    // ONLINE: Fetch the current page
    const sortValue = document.getElementById('sort-select').value;
    const [column, direction] = sortValue.split('.');

    let query = this.supabase
      .from('saves')
      .select(this.SAVES_LIST_COLUMNS)
      .order(column, { ascending: direction === 'asc' })
      .range(this.savesOffset, this.savesOffset + this.PAGE_SIZE - 1);

    // Apply view filters
    if (this.currentView === 'archived') {
      query = query.eq('is_archived', true);
    } else {
      query = query.eq('is_archived', false);
    }
    if (this.getHideNoContentEnabled()) {
      // Nulls never satisfy gt(), so this also excludes saves whose
      // word_count hasn't been computed yet - the same "no body text" set
      // cardThumb shows the broken-link icon for.
      query = query.gt('word_count', 0);
    }

    const { data, error } = await query;

    loading.classList.add('hidden');
    if (loadingMore) loadingMore.classList.add('hidden');

    if (error) {
      console.error('Error loading saves:', error);
      if (this.saves.length > 0) {
        // Already showing cached/previous data (rendered above, or from an
        // earlier page) — let it stand rather than blanking a working view,
        // but say so since it's now stale.
        this.showToast("Couldn't refresh — showing saved data", null, true);
      } else if (reset) {
        // No cache and the fetch failed: previously this left the screen
        // totally blank (empty of any message) because neither the loading
        // spinner nor the empty-state applied — indistinguishable from "no
        // saves yet" or "still loading" (issue #107). Show a distinct,
        // retryable error state instead.
        empty.classList.add('hidden');
        container.innerHTML = '';
        loadError.classList.remove('hidden');
      }
      return;
    }

    const page = data || [];
    this.hasMoreSaves = page.length === this.PAGE_SIZE;
    this.savesOffset += page.length;
    this.saves = reset ? page : this.saves.concat(page);
    window.StashAnalytics?.capture('saves_loaded', { view: this.currentView, page_count: page.length, total: this.saves.length });

    // UPDATE CACHE: merge this page's metadata into IndexedDB.
    if (page.length > 0) {
      window.StashDB.saveArticles(page);
    }

    // Prefetch article images + preload article text for offline reading.
    // Only the unarchived ("all") view is used as the source of truth for
    // "every unarchived save" — the archived view's saves are excluded from
    // offline caching by design (see prefetchOfflineImages). Scoped to just
    // this page's saves — earlier pages were already handled when they
    // loaded. Deferred to idle time so it never competes with the render
    // that just happened. Fire-and-forget.
    if (this.currentView !== 'archived') {
      const pageIndex = (this.savesOffset - page.length) / this.PAGE_SIZE;
      this.runWhenIdle(() => {
        this.prefetchOfflineImages(page);
        this.preloadOfflineArticles(page, pageIndex);
      });
    }

    // Once per session, on a fresh load of the main list: drop anything from
    // the local caches (metadata, article bodies, offline-image bookkeeping)
    // that's no longer on the server — otherwise those caches only ever grow,
    // even for saves deleted here or on another device. Cheap (id column
    // only) and idle-deferred, so it never competes with the render above.
    if (reset && this.currentView === 'all') {
      this.runWhenIdle(() => this.pruneStaleCache());
    }

    loadError.classList.add('hidden');
    if (this.saves.length === 0) {
      this.renderEmptyState();
      empty.classList.remove('hidden');
      container.innerHTML = ''; // Clear any cached data if server says empty (edge case)
    } else {
      empty.classList.add('hidden');
      this.renderSaves(reset ? {} : { appendItems: page });
    }
  }

  // Called by the #content-scroll listener in bindEvents() as the user nears
  // the bottom of the list.
  async loadMoreSaves() {
    if (this.loadingMoreSaves || !this.hasMoreSaves) return;
    this.loadingMoreSaves = true;
    try {
      await this.loadSaves({ reset: false });
    } finally {
      this.loadingMoreSaves = false;
    }
  }

  // For a brand-new account the empty list is the whole first screen, so it
  // has to say what to do next rather than just "nothing here".
  renderEmptyState() {
    const empty = document.getElementById('empty-state');
    const heading = empty.querySelector('h3');
    const body = empty.querySelector('p');

    if (this.currentView === 'archived') {
      heading.textContent = 'Nothing archived yet';
      body.innerHTML = 'Swipe a save to the left to file it here when you\'re done with it.';
    } else {
      heading.textContent = 'Your stash is empty';
      body.innerHTML = 'Save your first article: select <strong>+</strong> above and paste a link. On your phone you can also hit Share in any browser and pick Stash.';
    }
  }

  // Markup for one save card (optionally wrapped in the swipe-to-archive
  // container). Pulled out of renderSaves so the initial full render and the
  // "append the next page" path (see loadSaves/loadMoreSaves) share it.
  saveCardHtml(save, swipeEnabled, swipeRestores = false) {
    const isHighlight = !!save.highlight;
    const date = new Date(save.created_at).toLocaleDateString();

    // Real links, not click-handler divs: reachable and activatable from the
    // keyboard, and Cmd/Ctrl/middle-click opens the same article in a new tab
    // via the ?open=<id> deep link openDeepLinkSave() already understands
    // (see the extension's "Open" toast, which uses the same param).
    let cardHtml;
    if (isHighlight) {
      cardHtml = `
        <a class="save-card highlight" href="?open=${encodeURIComponent(save.id)}" data-id="${save.id}">
          <div class="save-card-content">
            <div class="save-card-site">${this.escapeHtml(save.site_name || '')}</div>
            <div class="save-card-highlight">"${this.escapeHtml(save.highlight)}"</div>
            <div class="save-card-title">${this.escapeHtml(save.title || 'Untitled')}</div>
            <div class="save-card-meta">
              <span class="save-card-date">${date}</span>
            </div>
          </div>
        </a>
      `;
    } else {
      // Reading time comes from the word_count column (see the
      // 20260904220221_saves_word_count.sql migration) — never from splitting
      // `save.content`, which the list view no longer fetches at all.
      const minutes = this.readingTime(save);
      const publishedDate = this.formattedPublishedDate(save);
      const publishedSuffix = publishedDate
        ? `<span class="meta-date-plain"> - ${this.escapeHtml(publishedDate)}</span>`
        : '';
      const readtime = minutes === null ? '' : `
              <span class="save-card-readtime">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="12" cy="12" r="9"></circle>
                  <path d="M12 7v5l3 2"></path>
                </svg>${minutes} min read${publishedSuffix}
              </span>`;
      cardHtml = `
        <a class="save-card" href="?open=${encodeURIComponent(save.id)}" data-id="${save.id}">
          <div class="save-card-content">
            <div class="save-card-body">
              <div class="save-card-site">${this.escapeHtml(save.site_name || this.hostFromUrl(save.url))}</div>
              <div class="save-card-title">${this.escapeHtml(save.title || 'Untitled')}</div>
              ${readtime}
            </div>
            <div class="save-card-thumb">${this.cardThumb(save)}</div>
          </div>
        </a>
      `;
    }

    if (!swipeEnabled) return cardHtml;

    // Wrap in a swipe container with the action revealed on left-swipe:
    // "Archive" on normal lists, "Move to Stash" in the archived view.
    const swipeActionSvg = swipeRestores
      ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="9 14 4 9 9 4"></polyline>
            <path d="M20 20v-7a4 4 0 0 0-4-4H4"></path>
          </svg>`
      : `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="21 8 21 21 3 21 3 8"></polyline>
            <rect x="1" y="3" width="22" height="5"></rect>
            <line x1="10" y1="12" x2="14" y2="12"></line>
          </svg>`;
    return `
      <div class="save-card-swipe" data-id="${save.id}">
        <div class="save-card-swipe-action" aria-hidden="true">
          ${swipeActionSvg}
          <span>${swipeRestores ? 'Move to Stash' : 'Archive'}</span>
        </div>
        ${cardHtml}
      </div>
    `;
  }

  // Wires up swipe-to-archive on every `.save-card-swipe` found under `root`
  // (a scope, not just the whole container, so appending a page only attaches
  // gesture handlers to the cards that are actually new).
  wireSwipeToArchive(root) {
    const restore = this.currentView === 'archived';
    root.querySelectorAll('.save-card-swipe').forEach(swipeEl => {
      const card = swipeEl.querySelector('.save-card');
      const save = this._savesById.get(swipeEl.dataset.id);
      if (card && save) this.attachSwipeToArchive(swipeEl, card, save, restore);
    });
  }

  // renderSaves() rebuilds the whole list (view switch, sort/search change,
  // or the first page of a fresh loadSaves()). renderSaves({ appendItems })
  // instead appends just the newly-loaded page onto the end without touching
  // the DOM for cards already on screen — see loadSaves/loadMoreSaves.
  renderSaves({ appendItems } = {}) {
    const container = document.getElementById('saves-container');

    // Keyed lookup for card->save resolution (click delegation, swipe
    // wiring). Rebuilt from the full list on every render; O(n) to build and
    // O(1) per lookup, replacing the old `this.saves.find()` per card, which
    // was O(n) per card and so O(n²) across the whole list.
    this._savesById = new Map(this.saves.map(s => [s.id, s]));

    // Every list gets the swipe wrapper: it commits an archive on normal
    // lists and an un-archive (restore) in the archived view.
    const swipeEnabled = true;
    const swipeRestores = this.currentView === 'archived';

    if (appendItems && appendItems.length) {
      const html = appendItems.map(save => this.saveCardHtml(save, swipeEnabled, swipeRestores)).join('');
      container.insertAdjacentHTML('beforeend', html);
      // Only the freshly-inserted cards need wiring — a page is at most
      // PAGE_SIZE items, so looking each one up by id is cheap.
      if (swipeEnabled) {
        appendItems.forEach(save => {
          const swipeEl = container.querySelector(`.save-card-swipe[data-id="${save.id}"]`);
          const card = swipeEl?.querySelector('.save-card');
          if (swipeEl && card) this.attachSwipeToArchive(swipeEl, card, save, swipeRestores);
        });
      }
      return;
    }

    container.innerHTML = this.saves.map(save => this.saveCardHtml(save, swipeEnabled, swipeRestores)).join('');

    if (swipeEnabled) this.wireSwipeToArchive(container);
  }

  // Attach a left-swipe gesture to a single save card. When `restore` is true
  // the gesture un-archives the save (archived view); otherwise it archives it.
  attachSwipeToArchive(swipeEl, cardEl, save, restore = false) {
    const action = swipeEl.querySelector('.save-card-swipe-action');
    const THRESHOLD = 90; // px of left-drag needed to commit the archive
    let startX = 0, startY = 0, dx = 0;
    let decided = false, horizontal = false;

    const onMove = (e) => {
      const mx = e.clientX - startX;
      const my = e.clientY - startY;

      // Decide once whether this gesture is a horizontal swipe or a vertical scroll
      if (!decided) {
        if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
        decided = true;
        horizontal = Math.abs(mx) > Math.abs(my);
        if (horizontal) {
          try { cardEl.setPointerCapture(e.pointerId); } catch (_) {}
        }
      }
      if (!horizontal) return;

      e.preventDefault();
      dx = Math.min(0, mx); // only allow dragging left
      cardEl.style.transform = `translateX(${dx}px)`;
      const progress = Math.min(1, Math.abs(dx) / THRESHOLD);
      if (action) action.style.opacity = String(0.5 + 0.5 * progress);
      swipeEl.classList.toggle('will-archive', Math.abs(dx) >= THRESHOLD);
    };

    const onUp = () => {
      cardEl.removeEventListener('pointermove', onMove);
      cardEl.removeEventListener('pointerup', onUp);
      cardEl.removeEventListener('pointercancel', onUp);
      if (!horizontal) return;

      // Any real drag should swallow the trailing click so the card doesn't open
      swipeEl._suppressClick = true;
      setTimeout(() => { swipeEl._suppressClick = false; }, 400);

      cardEl.style.transition = 'transform 0.2s ease';
      if (Math.abs(dx) >= THRESHOLD) {
        cardEl.style.transform = 'translateX(-100%)';
        setTimeout(() => {
          if (restore) this.restoreSaveById(save.id, swipeEl);
          else this.archiveSaveById(save.id, swipeEl);
        }, 160);
      } else {
        cardEl.style.transform = 'translateX(0)';
        swipeEl.classList.remove('will-archive');
        if (action) action.style.opacity = '';
      }
    };

    cardEl.addEventListener('pointerdown', (e) => {
      // Ignore secondary mouse buttons
      if (e.button && e.button !== 0) return;
      startX = e.clientX;
      startY = e.clientY;
      dx = 0;
      decided = false;
      horizontal = false;
      cardEl.style.transition = 'none';
      cardEl.addEventListener('pointermove', onMove);
      cardEl.addEventListener('pointerup', onUp);
      cardEl.addEventListener('pointercancel', onUp);
    });
  }

  // Archive a save by id (used by swipe-to-archive), collapsing its card out.
  async archiveSaveById(id, swipeEl) {
    // Collapse the row with a short animation, then remove it
    if (swipeEl) {
      swipeEl.style.maxHeight = `${swipeEl.offsetHeight}px`;
      swipeEl.style.overflow = 'hidden';
      requestAnimationFrame(() => {
        swipeEl.style.transition = 'max-height 0.25s ease, opacity 0.25s ease, margin 0.25s ease';
        swipeEl.style.maxHeight = '0px';
        swipeEl.style.opacity = '0';
        swipeEl.style.margin = '0';
      });
    }

    // Optimistically drop it from local state
    const idx = this.saves.findIndex(s => s.id === id);
    if (idx !== -1) this.saves.splice(idx, 1);

    const { error } = await this.supabase
      .from('saves')
      .update({ is_archived: true })
      .eq('id', id);

    if (error) {
      console.error('Error archiving save:', error);
      window.StashLog?.noteError('Archive failed: ' + (error.message || error), '', 'archiveSaveById');
      this.showToast('Could not archive — try again', {
        label: 'Report',
        onClick: () => this.bugReporter.open({ prefillError: true }),
      });
      this.loadSaves();
      return;
    }

    window.StashDB.saveArticles(this.saves);
    // Keep the cached copy's archived flag in sync so it doesn't flash back
    // into the "all" list on the next offline-first render.
    window.StashDB.setArchived(id, true);
    // Only unarchived saves stay offline-ready — drop this save's cached images.
    this.evictOfflineImages(id);
    window.StashAnalytics?.capture('save_archived', { via: 'swipe' });
    this.showToast('Archived', {
      label: 'Undo',
      onClick: () => this.unarchiveSaveById(id),
    });

    // Remove the collapsed node, or fall back to the empty state
    setTimeout(() => {
      swipeEl?.remove();
      if (this.saves.length === 0) {
        this.renderEmptyState();
        document.getElementById('empty-state').classList.remove('hidden');
      }
    }, 280);
  }

  // Restore a save by id (used by left-swipe in the archived view), collapsing
  // its card out of the archived list.
  async restoreSaveById(id, swipeEl) {
    if (swipeEl) {
      swipeEl.style.maxHeight = `${swipeEl.offsetHeight}px`;
      swipeEl.style.overflow = 'hidden';
      requestAnimationFrame(() => {
        swipeEl.style.transition = 'max-height 0.25s ease, opacity 0.25s ease, margin 0.25s ease';
        swipeEl.style.maxHeight = '0px';
        swipeEl.style.opacity = '0';
        swipeEl.style.margin = '0';
      });
    }

    // Optimistically drop it from the archived list
    const idx = this.saves.findIndex(s => s.id === id);
    if (idx !== -1) this.saves.splice(idx, 1);

    const { error } = await this.supabase
      .from('saves')
      .update({ is_archived: false })
      .eq('id', id);

    if (error) {
      console.error('Error restoring save:', error);
      window.StashLog?.noteError('Unarchive failed: ' + (error.message || error), '', 'restoreSaveById');
      this.showToast('Could not move — try again', {
        label: 'Report',
        onClick: () => this.bugReporter.open({ prefillError: true }),
      });
      this.loadSaves();
      return;
    }

    window.StashDB.saveArticles(this.saves);
    window.StashDB.setArchived(id, false);
    window.StashAnalytics?.capture('save_unarchived', { via: 'swipe' });
    this.showToast('Moved to Stash', {
      label: 'Undo',
      onClick: () => this.archiveSaveById(id),
    });

    setTimeout(() => {
      swipeEl?.remove();
      if (this.saves.length === 0) {
        this.renderEmptyState();
        document.getElementById('empty-state').classList.remove('hidden');
      }
    }, 280);
  }

  // Undo an archive (used by the "Undo" action in the archive toast).
  async unarchiveSaveById(id) {
    const { error } = await this.supabase
      .from('saves')
      .update({ is_archived: false })
      .eq('id', id);

    if (error) {
      console.error('Error restoring save:', error);
      window.StashLog?.noteError('Unarchive failed: ' + (error.message || error), '', 'unarchiveSaveById');
      this.showToast('Could not undo — try again', {
        label: 'Report',
        onClick: () => this.bugReporter.open({ prefillError: true }),
      });
      return;
    }

    // Keep the cache in sync so the restored item is filed correctly on the
    // next offline-first render (rather than lingering as archived).
    window.StashDB.setArchived(id, false);
    window.StashAnalytics?.capture('save_unarchived', { via: 'undo' });

    // Reload the current list so the restored item reappears
    await this.loadSaves();
    this.showToast('Restored');
  }

  // Lightweight toast helper. Pass an optional action ({ label, onClick }) to
  // render a tappable button (e.g. "Undo") alongside the message.
  // `persist` keeps the toast up until the user dismisses it instead of
  // auto-hiding — used for errors, which shouldn't vanish before they're
  // read. A toast with an action button always persists, whether or not
  // `persist` is passed explicitly.
  showToast(message, action = null, persist = false) {
    const toast = document.getElementById('toast');
    const msg = document.getElementById('toast-message');
    if (!toast || !msg) return;
    msg.textContent = message;

    // Clear any action/close button left over from a previous toast
    toast.querySelector('.toast-action')?.remove();
    toast.querySelector('.toast-close')?.remove();

    const hasAction = !!(action && action.label && typeof action.onClick === 'function');
    if (hasAction) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        clearTimeout(this._toastTimer);
        toast.classList.add('hidden');
        action.onClick();
      });
      toast.appendChild(btn);
    }

    const shouldPersist = persist || hasAction;
    if (shouldPersist) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'toast-close';
      closeBtn.setAttribute('aria-label', 'Dismiss');
      closeBtn.innerHTML = '&times;';
      closeBtn.addEventListener('click', () => {
        clearTimeout(this._toastTimer);
        toast.classList.add('hidden');
      });
      toast.appendChild(closeBtn);
    }

    toast.classList.remove('hidden');
    clearTimeout(this._toastTimer);
    if (!shouldPersist) {
      this._toastTimer = setTimeout(() => toast.classList.add('hidden'), 2500);
    }
  }

  // Shared open/close for every `.modal` (Add URL, Podcast, Share Token,
  // Import, Install, and — via BugReporter, which holds its own reference to
  // this app — Bug Report). Adds the three things a click-driven show/hide
  // pair doesn't get for free: a focus trap so Tab can't land on whatever is
  // behind the modal, Escape-to-close, and returning focus to whatever
  // opened it. `onClose` should be the modal's own hideXModal()/close(), so
  // any guard it has (e.g. "not while a request is in flight") still applies
  // to Escape and still owns actually calling closeModal().
  openModal(modal, { focusEl, onClose } = {}) {
    if (!modal) return;
    this._modalTrigger = document.activeElement;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.classList.remove('hidden');
    (focusEl || this.modalFocusables(modal)[0])?.focus();

    this._modalKeydownHandler = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose?.();
        return;
      }
      if (e.key !== 'Tab') return;
      const focusable = this.modalFocusables(modal);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', this._modalKeydownHandler);
  }

  closeModal(modal) {
    if (!modal) return;
    modal.classList.add('hidden');
    if (this._modalKeydownHandler) {
      document.removeEventListener('keydown', this._modalKeydownHandler);
      this._modalKeydownHandler = null;
    }
    this._modalTrigger?.focus?.();
    this._modalTrigger = null;
  }

  modalFocusables(modal) {
    return Array.from(
      modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
    ).filter((el) => el.offsetParent !== null && !el.disabled);
  }

  // Ask the Service Worker to retry the pending-save queue when connectivity
  // returns. No-op on browsers without the Background Sync API; syncPendingShares
  // remains the immediate fallback on app open / online.
  async requestBackgroundSync() {
    if (!('serviceWorker' in navigator) || !('SyncManager' in window)) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      await reg.sync.register('sync-pending-saves');
    } catch (e) {
      // Background Sync unavailable; ignore.
    }
  }

  async syncPendingShares() {
    if (!navigator.onLine) {
      // Offline: hand off to Background Sync so queued saves retry later.
      this.requestBackgroundSync();
      return;
    }
    let pending;
    try {
      pending = await window.StashDB.getPendingShares();
    } catch (e) {
      return;
    }
    if (!pending.length) return;

    const accessToken = await this.getAccessToken();
    let synced = 0;
    for (const { key, data } of pending) {
      try {
        // Drain through the scraper so the full article is ingested, not just
        // the shared link that was queued while offline.
        const ok = await window.StashSave.saveViaScrape(data, accessToken);
        if (ok) {
          await window.StashDB.deletePendingShare(key);
          synced++;
        }
      } catch (e) {
        // Leave in queue, try again next time
      }
    }
    if (synced > 0) {
      this.loadSaves();
    }
  }

  updateOnlineStatus() {
    const toast = document.getElementById('toast');
    const msg = document.getElementById('toast-message');

    if (navigator.onLine) {
        msg.textContent = "Back online";
        toast.classList.remove('hidden');
        setTimeout(() => toast.classList.add('hidden'), 3000);

        this.syncPendingShares();
    } else {
        msg.textContent = "You are offline. Showing cached content.";
        toast.classList.remove('hidden');
        setTimeout(() => toast.classList.add('hidden'), 5000);
    }
  }

  // Settings → Article List → "Hide Articles With No Body Text". Off by
  // default: a save with no extracted content still shows (with the
  // broken-link icon, see cardThumb) unless the user opts into hiding it.
  getHideNoContentEnabled() {
    return localStorage.getItem('stash-hide-no-content') === '1'; // off by default
  }

  // --- Offline image downloads -------------------------------------------
  // Proactively caches every unarchived save's article images (into
  // stash-images-v1 via the Cache API) so the reading pane still renders
  // them with no network, not just the article text that STORE_ARTICLES
  // already caches. Only unarchived saves stay offline-ready — archiving a
  // save evicts its images (see evictOfflineImages, called from
  // archiveSaveById). Always on — no per-user setting for it.
  shouldPrefetchOfflineImagesNow() {
    return navigator.onLine;
  }

  async hasOfflineStorageHeadroom() {
    if (!navigator.storage || !navigator.storage.estimate) return true;
    try {
      const { usage, quota } = await navigator.storage.estimate();
      if (!quota) return true;
      return (usage / quota) < 0.8;
    } catch (e) {
      return true;
    }
  }

  // Runs `fn` when the browser is otherwise idle (falling back to a short
  // timeout where requestIdleCallback isn't available, e.g. Safari), so
  // background prefetch/preload work never competes with rendering the page
  // that was just loaded.
  runWhenIdle(fn) {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => fn(), { timeout: 2000 });
    } else {
      setTimeout(fn, 200);
    }
  }

  // Downloads article images for every save in `saves` that isn't already
  // fully cached, honoring the enabled/Wi-Fi-only settings and a storage
  // headroom check. Inline article images (as opposed to the og:image in
  // `image_url`) are only found when `save.content` is already loaded —
  // the list view doesn't fetch it (see SAVES_LIST_COLUMNS), so this mainly
  // catches inline images for saves preloadOfflineArticles has already
  // fetched the body for, or that the reader has opened. Up to 4 images
  // download concurrently rather than one at a time. Fire-and-forget:
  // callers don't await this.
  async prefetchOfflineImages(saves) {
    if (this.offlinePrefetchInFlight) return;
    if (!('caches' in window) || !window.StashOffline || !window.StashDB) return;
    if (!this.shouldPrefetchOfflineImagesNow()) return;
    if (!saves || !saves.length) return;

    this.offlinePrefetchInFlight = true;
    try {
      if (!(await this.hasOfflineStorageHeadroom())) return;

      const cache = await caches.open(window.StashOffline.IMAGE_CACHE_NAME);
      const queue = saves.filter(s => !s.is_archived); // only unarchived saves stay offline-ready
      const CONCURRENCY = 4;
      let next = 0;

      const worker = async () => {
        while (next < queue.length) {
          const save = queue[next++];
          if (!this.shouldPrefetchOfflineImagesNow()) return; // went offline mid-pass

          const urls = window.StashOffline.extractImageUrls(save);
          const existing = await window.StashDB.getOfflineStatus(save.id);
          const urlsKey = urls.join('\n');
          if (existing && existing.allCached && (existing.imageUrls || []).join('\n') === urlsKey) {
            continue; // already fully cached for this exact set of image URLs
          }

          let failures = 0;
          await Promise.all(urls.map(async (url) => {
            try {
              if (await cache.match(url)) return;
              // Cross-origin article images rarely send CORS headers for plain
              // <img> use, so request them the same way the browser's own
              // <img> tag would (no-cors, opaque response) — that's still
              // cacheable and renders fine as an <img src>, just unreadable
              // from script, which is all we need here.
              const res = await fetch(url, { mode: 'no-cors' });
              await cache.put(url, res);
            } catch (e) {
              failures++;
            }
          }));

          await window.StashDB.setOfflineStatus(save.id, {
            imageUrls: urls,
            allCached: failures === 0,
            cachedAt: Date.now(),
          });
        }
      };

      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
    } finally {
      this.offlinePrefetchInFlight = false;
    }
  }

  // Preloads full article text (and, once it's loaded, that save's inline
  // images) for offline reading, without waiting for the user to open every
  // article first. Scoped to saves that are either recent or among the most
  // recently saved — see OFFLINE_PRELOAD_DAYS / OFFLINE_PRELOAD_COUNT —
  // rather than the whole stash, so this stays a background nice-to-have and
  // never turns back into "download everything". Reuses the same
  // storage-headroom gating as prefetchOfflineImages. Fire-and-forget:
  // callers don't await this.
  //
  // `pageIndex` is this page's position in the paginated list (0 for the
  // first page loaded this session) — the "most recently saved" check only
  // needs to know whether this page is still within the first
  // OFFLINE_PRELOAD_COUNT saves, not a separate query.
  async preloadOfflineArticles(saves, pageIndex = 0) {
    if (this.offlineContentPreloadInFlight) return;
    if (!window.StashDB?.getArticleContent || !window.StashDB?.saveArticleContent) return;
    if (!this.shouldPrefetchOfflineImagesNow()) return; // same gating as image prefetch
    if (!saves || !saves.length) return;

    const cutoff = Date.now() - this.OFFLINE_PRELOAD_DAYS * 24 * 60 * 60 * 1000;
    const recentEnough = (save) => new Date(save.created_at).getTime() >= cutoff;
    const withinTopCount = (indexInPage) =>
      pageIndex * this.PAGE_SIZE + indexInPage < this.OFFLINE_PRELOAD_COUNT;

    const candidates = saves.filter((save, i) =>
      !save.is_archived && !save.highlight && (recentEnough(save) || withinTopCount(i)));
    if (!candidates.length) return;

    this.offlineContentPreloadInFlight = true;
    try {
      if (!(await this.hasOfflineStorageHeadroom())) return;

      const CONCURRENCY = 4;
      let next = 0;
      const worker = async () => {
        while (next < candidates.length) {
          const save = candidates[next++];
          if (!this.shouldPrefetchOfflineImagesNow()) return;
          if (typeof save.content === 'string') continue; // already in hand

          try {
            const cached = await window.StashDB.getArticleContent(save.id);
            if (typeof cached === 'string') {
              save.content = cached;
              continue; // already cached from an earlier session
            }
          } catch (e) { /* fall through to a network fetch */ }

          if (!navigator.onLine) continue;
          try {
            const { data, error } = await this.supabase
              .from('saves')
              .select('content')
              .eq('id', save.id)
              .single();
            if (error || !data) continue;
            const content = data.content || '';
            await window.StashDB.saveArticleContent(save.id, content);
            save.content = content;
            // Now that content is loaded, this save's inline images (not
            // just its og:image) can be found and cached too.
            this.prefetchOfflineImages([save]);
          } catch (e) { /* best-effort — try again next time this save shows up */ }
        }
      };

      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, worker));
    } finally {
      this.offlineContentPreloadInFlight = false;
    }
  }

  // Once per session: fetches every id currently on the server for this
  // user and drops anything from the local caches that isn't in that set
  // (see StashDB.pruneMissingArticles). Only the id column is requested, so
  // this stays cheap even for a large stash. Best-effort — skipped offline,
  // and any failure just leaves the prune for next session.
  async pruneStaleCache() {
    if (this._prunedThisSession) return;
    if (!window.StashDB?.pruneMissingArticles) return;
    if (!navigator.onLine) return;
    this._prunedThisSession = true;
    try {
      const { data, error } = await this.supabase.from('saves').select('id');
      if (error || !data) return;
      await window.StashDB.pruneMissingArticles(data.map(s => s.id));
    } catch (e) {
      /* best-effort */
    }
  }

  // Drops a save's cached images and bookkeeping — called when a save is
  // archived, since only unarchived saves are meant to stay offline-ready.
  async evictOfflineImages(id) {
    if (!('caches' in window) || !window.StashOffline || !window.StashDB) return;
    try {
      const status = await window.StashDB.getOfflineStatus(id);
      if (status && status.imageUrls && status.imageUrls.length) {
        const cache = await caches.open(window.StashOffline.IMAGE_CACHE_NAME);
        for (const url of status.imageUrls) {
          await cache.delete(url);
        }
      }
      await window.StashDB.deleteOfflineStatus(id);
    } catch (e) {
      // Best-effort; a leftover cached image just ages out under quota pressure.
    }
  }

  setView(view) {
    this.currentView = view;

    // Update bottom tab bar active state
    document.querySelectorAll('.bottom-nav-item[data-view]').forEach(item => {
      item.classList.toggle('active', item.dataset.view === view);
    });

    // Sorting and adding a URL only apply to lists of saves, so hide those
    // controls on Podcasts and Settings (search stays visible on every view).
    const showSavesControls = (view === 'all' || view === 'archived') ? '' : 'none';
    const headerSort = document.getElementById('header-sort');
    if (headerSort) {
      headerSort.style.display = showSavesControls;
    }
    const headerAddBtn = document.getElementById('header-add-btn');
    if (headerAddBtn) {
      headerAddBtn.style.display = showSavesControls;
    }

    // Toggle between the saves view and the settings view
    const savesView = document.getElementById('saves-view');
    const settingsView = document.getElementById('settings-view');
    if (view === 'settings') {
      savesView.classList.add('hidden');
      settingsView.classList.remove('hidden');
      // Always land on the settings list (not a lingering stats panel)
      document.getElementById('settings-list').classList.remove('hidden');
      document.getElementById('settings-stats').classList.add('hidden');
      return;
    }

    savesView.classList.remove('hidden');
    settingsView.classList.add('hidden');

    if (view === 'podcasts') {
      this.loadPodcasts();
    } else {
      this.loadSaves();
    }
  }

  // Podcasts view (Listen Later, #12)
  async loadPodcasts() {
    // Guard against a call that lands before/after the signed-in user is set
    // (STASH-D): the query below reads this.user.id, which threw "Cannot read
    // properties of null (reading 'id')" when this ran without a session.
    if (!this.user) return;

    const container = document.getElementById('saves-container');
    const loading = document.getElementById('loading');
    const empty = document.getElementById('empty-state');

    empty.classList.add('hidden');
    loading.classList.remove('hidden');
    container.innerHTML = '';

    const [{ data, error }, { data: feed }] = await Promise.all([
      this.supabase
        .from('podcast_episodes')
        .select('id, title, description, audio_url, duration_seconds, created_at, artwork_url, chapters')
        .order('created_at', { ascending: false }),
      this.supabase
        .from('podcast_feeds')
        .select('token, subscribed')
        .eq('user_id', this.user.id)
        .single(),
    ]);

    loading.classList.add('hidden');

    const playerLib = window.StashPodcastPlayer;
    const episodes = (!error && data)
      ? data.map((ep) => ({
          ...ep,
          chapters: playerLib ? playerLib.normalizeChapters(ep.chapters) : [],
        }))
      : [];
    this.podcastEpisodes = episodes;
    this._podcastEpisodesById = new Map(episodes.map((ep) => [String(ep.id), ep]));

    // Keep the currently loaded episode's metadata (e.g. chapters) fresh if it
    // was restored from localStorage before the Supabase list finished loading.
    if (this.currentPodcast) {
      const fresh = this._podcastEpisodesById.get(String(this.currentPodcast.id));
      if (fresh) {
        this.currentPodcast = { ...this.currentPodcast, ...fresh };
        playerLib?.saveLastEpisode(undefined, this.currentPodcast);
      }
    }

    const isOwner = this.user && this.user.id === CONFIG.OWNER_USER_ID;
    // Everyone gets a self-serve "make one now" button. It POSTs to the
    // `request-podcast` Edge Function, which rate-limits per user and then
    // fires the daily GitHub workflow scoped to just this user — no GitHub
    // account needed on the user's side.
    const makeNowBtn = `
      <button type="button" id="podcast-make-now-btn" class="btn primary podcast-generate-btn"
        onclick="window.stashApp.requestPodcastNow(this)">
        🎙️ Make an episode now
      </button>`;
    // Owner keeps a link straight to the Actions page for a full multi-user
    // run / debugging; it's demoted to a secondary link now that the button
    // above covers the common case.
    const generateBtn = isOwner ? `
      <a class="btn secondary podcast-generate-link" href="${CONFIG.PODCAST_WORKFLOW_URL}" target="_blank" rel="noopener"
         title="Owner only: open the GitHub Actions workflow (e.g. to run a full multi-user generation).">
        ⚙️ Open workflow
      </a>` : '';
    const subscribeBlock = this.buildPodcastSubscribeBlock(feed);

    if (episodes.length === 0) {
      container.innerHTML = `
        <div class="podcasts-view">
          <div class="podcasts-header">
            <p class="podcasts-intro">Your saved articles, turned into a conversational AI podcast.</p>
            ${subscribeBlock}
            ${makeNowBtn}
            ${generateBtn}
          </div>
          <div class="podcasts-empty">
            <div class="empty-icon">🎧</div>
            <h3>No episodes yet</h3>
            <p>${feed && feed.subscribed
              ? 'Your first episode arrives tomorrow morning, once you’ve saved a few things.'
              : 'Turn on your podcast above to get a daily episode from what you save.'}</p>
          </div>
        </div>`;
      return;
    }

    const cards = episodes.map((ep) => this.renderPodcastEpisodeCard(ep)).join('');

    container.innerHTML = `
      <div class="podcasts-view">
        <div class="podcasts-header">
          <p class="podcasts-intro">Your saved articles, turned into a conversational AI podcast.</p>
          ${subscribeBlock}
          ${makeNowBtn}
          ${generateBtn}
        </div>
        <div class="podcasts-list">${cards}</div>
      </div>`;

    this.syncPodcastUI();
  }

  renderPodcastEpisodeCard(ep) {
    const playerLib = window.StashPodcastPlayer;
    const epId = String(ep.id);
    const isActive = this.currentPodcast && String(this.currentPodcast.id) === epId;
    const date = ep.created_at
      ? new Date(ep.created_at).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        })
      : '';
    const durationSec = Number(ep.duration_seconds) || (isActive && Number.isFinite(this.podcastAudio?.duration) ? this.podcastAudio.duration : 0);
    const durationLabel = durationSec > 0 ? (playerLib ? playerLib.formatTime(durationSec) : this.formatTime(durationSec)) : '';
    const savedPos = playerLib ? playerLib.getEpisodePosition(undefined, epId) : 0;
    const currentPos = isActive
      ? (Number.isFinite(this.podcastAudio?.currentTime) ? this.podcastAudio.currentTime : savedPos)
      : savedPos;
    const chapters = playerLib ? playerLib.normalizeChapters(ep.chapters) : [];
    const activeChapterIdx = isActive && playerLib
      ? playerLib.getActiveChapterIndex(chapters, currentPos)
      : -1;
    const chaptersExpanded = isActive
      ? !this._collapsedActiveChapters.has(epId)
      : this._expandedChapters.has(epId);

    const safeArt = ep.artwork_url ? this.safeImageUrl(ep.artwork_url) : '';
    const artworkHtml = safeArt
      ? `<img class="podcast-episode-artwork" src="${safeArt}" alt="" loading="lazy" decoding="async">`
      : '';

    const speedOptions = (playerLib?.SPEEDS || [0.75, 1, 1.1, 1.25, 1.5, 2])
      .map((s) => `<option value="${s}"${Math.abs(s - this.podcastSpeed) < 0.001 ? ' selected' : ''}>${s}x</option>`)
      .join('');

    const chaptersHtml = chapters.length > 0 ? `
      <div class="podcast-chapters">
        <button
          type="button"
          class="podcast-chapters-toggle"
          data-episode-id="${this.escapeHtml(epId)}"
          aria-expanded="${chaptersExpanded ? 'true' : 'false'}"
        >
          <span>Chapters (${chapters.length})</span>
          <svg class="podcast-chapters-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
        <div class="podcast-chapters-list${chaptersExpanded ? '' : ' hidden'}">
          ${chapters.map((ch, idx) => {
            const isCurrentCh = idx === activeChapterIdx;
            const timeLabel = playerLib ? playerLib.formatTime(ch.startTime) : this.formatTime(ch.startTime);
            return `
              <button
                type="button"
                class="podcast-chapter-row${isCurrentCh ? ' podcast-chapter-row--active' : ''}"
                data-episode-id="${this.escapeHtml(epId)}"
                data-start-time="${ch.startTime}"
                data-chapter-index="${idx}"
                ${isCurrentCh ? 'aria-current="true"' : ''}
              >
                <span class="podcast-chapter-time">${timeLabel}</span>
                <span class="podcast-chapter-title">${this.escapeHtml(ch.title)}</span>
              </button>`;
          }).join('')}
        </div>
      </div>` : '';

    if (isActive && ep.audio_url) {
      const pct = durationSec > 0 ? Math.min(100, Math.max(0, (currentPos / durationSec) * 100)) : 0;
      const elapsedText = playerLib ? playerLib.formatTime(currentPos) : this.formatTime(currentPos);
      const remainingText = playerLib ? playerLib.formatRemaining(currentPos, durationSec) : '-0:00';
      const statusLabel = this.podcastPlaying ? 'Playing' : 'Paused';

      return `
        <article class="podcast-episode podcast-episode--active" data-id="${this.escapeHtml(epId)}" data-episode-id="${this.escapeHtml(epId)}">
          <div class="podcast-episode-header">
            ${artworkHtml}
            <div class="podcast-episode-header-body">
              <div class="podcast-episode-top-row">
                <span class="podcast-status-pill${this.podcastPlaying ? ' is-playing' : ''}" data-podcast-status>
                  <span class="podcast-status-dot" aria-hidden="true"></span>
                  <span class="podcast-status-text">${statusLabel}</span>
                </span>
                <div class="podcast-episode-meta">${date}${durationLabel ? ` · ${durationLabel}` : ''}</div>
              </div>
              <div class="podcast-episode-title">${this.escapeHtml(ep.title || 'Untitled Episode')}</div>
            </div>
          </div>
          ${ep.description ? `<div class="podcast-episode-desc">${ep.description}</div>` : ''}
          <div class="podcast-card-player">
            <div class="podcast-card-scrub-wrap">
              <div class="podcast-card-scrub-track" aria-hidden="true">
                <div class="podcast-card-scrub-fill" data-card-progress style="width: ${pct.toFixed(2)}%;"></div>
              </div>
              <input
                type="range"
                class="podcast-card-scrub"
                data-episode-id="${this.escapeHtml(epId)}"
                min="0"
                max="${Math.max(1, Math.floor(durationSec || 100))}"
                step="1"
                value="${Math.floor(currentPos)}"
                aria-label="Seek episode"
              >
            </div>
            <div class="podcast-card-times">
              <span data-card-elapsed>${elapsedText}</span>
              <span data-card-remaining>${remainingText}</span>
            </div>
            <div class="podcast-card-controls">
              <button type="button" class="podcast-card-skip-btn podcast-card-back-btn" data-episode-id="${this.escapeHtml(epId)}" aria-label="Skip back 15 seconds">-15s</button>
              <button type="button" class="podcast-play-btn podcast-play-btn--circle" data-episode-id="${this.escapeHtml(epId)}" aria-label="${this.podcastPlaying ? 'Pause' : 'Play'}">
                <svg class="play-icon${this.podcastPlaying ? ' hidden' : ''}" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <polygon points="6 3 20 12 6 21 6 3"></polygon>
                </svg>
                <svg class="pause-icon${this.podcastPlaying ? '' : ' hidden'}" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="4" width="4" height="16"></rect>
                  <rect x="14" y="4" width="4" height="16"></rect>
                </svg>
              </button>
              <button type="button" class="podcast-card-skip-btn podcast-card-forward-btn" data-episode-id="${this.escapeHtml(epId)}" aria-label="Skip forward 30 seconds">+30s</button>
              <select class="podcast-card-speed" data-episode-id="${this.escapeHtml(epId)}" aria-label="Playback speed" title="Playback speed">
                ${speedOptions}
              </select>
            </div>
          </div>
          ${chaptersHtml}
        </article>`;
    }

    const resumePct = savedPos > 0 && durationSec > 0 ? Math.min(100, Math.max(0, (savedPos / durationSec) * 100)) : 0;
    const actionLabel = savedPos > 0
      ? `Resume ${playerLib ? playerLib.formatTime(savedPos) : this.formatTime(savedPos)}`
      : 'Play';

    return `
      <article class="podcast-episode" data-id="${this.escapeHtml(epId)}" data-episode-id="${this.escapeHtml(epId)}">
        <div class="podcast-episode-header podcast-episode-header--inactive">
          ${artworkHtml}
          <div class="podcast-episode-header-body">
            <div class="podcast-episode-title">${this.escapeHtml(ep.title || 'Untitled Episode')}</div>
            <div class="podcast-episode-meta">${date}${durationLabel ? ` · ${durationLabel}` : ''}</div>
          </div>
          ${ep.audio_url ? `
            <button type="button" class="podcast-play-btn podcast-resume-btn" data-episode-id="${this.escapeHtml(epId)}" aria-label="${this.escapeHtml(actionLabel)} ${this.escapeHtml(ep.title || 'episode')}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <polygon points="6 3 20 12 6 21 6 3"></polygon>
              </svg>
              <span>${actionLabel}</span>
            </button>` : ''}
        </div>
        ${savedPos > 0 && ep.audio_url ? `
          <div class="podcast-resume-bar" aria-hidden="true">
            <div class="podcast-resume-bar-fill" style="width: ${resumePct.toFixed(1)}%;"></div>
          </div>` : ''}
        ${ep.description ? `<div class="podcast-episode-desc">${ep.description}</div>` : ''}
        ${!ep.audio_url ? `<div class="podcast-episode-pending">⏳ Audio is still being generated…</div>` : ''}
        ${chaptersHtml}
      </article>`;
  }

  refreshPodcastCards() {
    if (this.currentView !== 'podcasts' || !this.podcastEpisodes.length) return;
    const list = document.querySelector('#saves-container .podcasts-list');
    if (!list) return;
    list.innerHTML = this.podcastEpisodes.map((ep) => this.renderPodcastEpisodeCard(ep)).join('');
  }

  bindPodcastEvents() {
    const miniPlay = document.getElementById('mini-player-play');
    const miniBack = document.getElementById('mini-player-back');
    const miniForward = document.getElementById('mini-player-forward');
    const miniSpeed = document.getElementById('mini-player-speed');
    const miniScrub = document.getElementById('mini-player-scrub');
    const miniDismiss = document.getElementById('mini-player-dismiss');
    const miniInfo = document.querySelector('#podcast-mini-player .mini-player-info');

    miniPlay?.addEventListener('click', () => this.togglePodcastPlayback());
    miniBack?.addEventListener('click', () => this.seekPodcastBy(-15));
    miniForward?.addEventListener('click', () => this.seekPodcastBy(30));
    miniSpeed?.addEventListener('change', (e) => this.setPodcastSpeed(e.target.value));
    miniScrub?.addEventListener('input', (e) => this.seekPodcastTo(parseFloat(e.target.value)));
    miniScrub?.addEventListener('change', (e) => {
      this.seekPodcastTo(parseFloat(e.target.value));
      this.persistPodcastPosition(true);
    });
    miniDismiss?.addEventListener('click', () => this.dismissPodcastPlayer());
    miniInfo?.addEventListener('click', () => {
      if (this.currentView !== 'podcasts') {
        this.setView('podcasts');
      }
    });

    // Delegated podcast card interactions inside #saves-container
    const savesContainer = document.getElementById('saves-container');
    savesContainer?.addEventListener('click', (e) => {
      const playBtn = e.target.closest('.podcast-play-btn');
      if (playBtn) {
        const epId = playBtn.dataset.episodeId;
        if (this.currentPodcast && String(this.currentPodcast.id) === epId) {
          this.togglePodcastPlayback();
        } else {
          const ep = this._podcastEpisodesById.get(epId);
          if (ep) this.loadPodcastEpisode(ep, { autoplay: true });
        }
        return;
      }

      const backBtn = e.target.closest('.podcast-card-back-btn');
      if (backBtn) {
        this.seekPodcastBy(-15);
        return;
      }

      const fwdBtn = e.target.closest('.podcast-card-forward-btn');
      if (fwdBtn) {
        this.seekPodcastBy(30);
        return;
      }

      const chaptersToggle = e.target.closest('.podcast-chapters-toggle');
      if (chaptersToggle) {
        const epId = chaptersToggle.dataset.episodeId;
        const isActive = this.currentPodcast && String(this.currentPodcast.id) === epId;
        const listEl = chaptersToggle.nextElementSibling;
        const nextExpanded = listEl ? listEl.classList.contains('hidden') : false;
        if (isActive) {
          if (nextExpanded) {
            this._collapsedActiveChapters.delete(epId);
          } else {
            this._collapsedActiveChapters.add(epId);
          }
        } else {
          if (nextExpanded) {
            this._expandedChapters.add(epId);
          } else {
            this._expandedChapters.delete(epId);
          }
        }
        listEl?.classList.toggle('hidden', !nextExpanded);
        chaptersToggle.setAttribute('aria-expanded', String(nextExpanded));
        return;
      }

      const chapterRow = e.target.closest('.podcast-chapter-row');
      if (chapterRow) {
        const epId = chapterRow.dataset.episodeId;
        const startTime = Number(chapterRow.dataset.startTime);
        if (!Number.isFinite(startTime)) return;
        if (this.currentPodcast && String(this.currentPodcast.id) === epId) {
          this.seekPodcastTo(startTime);
          this.persistPodcastPosition(true);
          if (!this.podcastPlaying) {
            this.togglePodcastPlayback();
          }
        } else {
          const ep = this._podcastEpisodesById.get(epId);
          if (ep) {
            this.loadPodcastEpisode(ep, { autoplay: true, seekTo: startTime });
          }
        }
      }
    });

    savesContainer?.addEventListener('change', (e) => {
      const speedSel = e.target.closest('.podcast-card-speed');
      if (speedSel) {
        this.setPodcastSpeed(speedSel.value);
        return;
      }
      const scrub = e.target.closest('.podcast-card-scrub');
      if (scrub) {
        this.seekPodcastTo(parseFloat(scrub.value));
        this.persistPodcastPosition(true);
      }
    });

    savesContainer?.addEventListener('input', (e) => {
      const scrub = e.target.closest('.podcast-card-scrub');
      if (scrub) {
        this.seekPodcastTo(parseFloat(scrub.value));
      }
    });

    // Persist playback position when the page is hidden or unloaded
    window.addEventListener('pagehide', () => this.persistPodcastPosition(true));
    window.addEventListener('beforeunload', () => this.persistPodcastPosition(true));
  }

  initPodcastAudio() {
    if (this.podcastAudio) return this.podcastAudio;
    const audio = new Audio();
    audio.preload = 'metadata';
    audio.playbackRate = this.podcastSpeed;
    this.podcastAudio = audio;

    audio.addEventListener('loadedmetadata', () => {
      audio.playbackRate = this.podcastSpeed;
      if (this._pendingPodcastSeek !== null) {
        const target = window.StashPodcastPlayer
          ? window.StashPodcastPlayer.clampSeekTime(this._pendingPodcastSeek, audio.duration)
          : Math.max(0, this._pendingPodcastSeek);
        this._pendingPodcastSeek = null;
        try {
          audio.currentTime = target;
        } catch {
          // Ignore seek errors on unseekable streams.
        }
      }
      this.syncPodcastUI();
      this.updateMediaSessionPositionState();
    });

    audio.addEventListener('timeupdate', () => {
      this.syncPodcastUI();
      this.persistPodcastPosition(false);
    });

    audio.addEventListener('play', () => {
      this.podcastPlaying = true;
      audio.playbackRate = this.podcastSpeed;
      this.syncPodcastUI();
      this.updateMediaSessionPlaybackState('playing');
      this.updateMediaSessionPositionState();
    });

    audio.addEventListener('pause', () => {
      this.podcastPlaying = false;
      this.persistPodcastPosition(true);
      this.syncPodcastUI();
      this.updateMediaSessionPlaybackState('paused');
      this.updateMediaSessionPositionState();
    });

    audio.addEventListener('seeked', () => {
      this.persistPodcastPosition(true);
      this.syncPodcastUI();
      this.updateMediaSessionPositionState();
    });

    audio.addEventListener('ended', () => {
      this.podcastPlaying = false;
      if (this.currentPodcast) {
        window.StashPodcastPlayer?.clearEpisodePosition(undefined, this.currentPodcast.id);
      }
      this.syncPodcastUI();
      this.refreshPodcastCards();
      this.updateMediaSessionPlaybackState('none');
    });

    audio.addEventListener('error', (e) => {
      console.error('Podcast audio error:', e);
      this.podcastPlaying = false;
      this.syncPodcastUI();
    });

    return audio;
  }

  restoreLastPodcast() {
    const playerLib = window.StashPodcastPlayer;
    if (!playerLib) return;
    this.podcastSpeed = playerLib.getPreferredSpeed();
    const lastEp = playerLib.getLastEpisode();
    if (!lastEp) return;
    const savedPos = playerLib.getEpisodePosition(undefined, lastEp.id);
    this.loadPodcastEpisode(lastEp, { autoplay: false, seekTo: savedPos });
  }

  loadPodcastEpisode(episode, options = {}) {
    if (!episode || !episode.audio_url) return;
    const playerLib = window.StashPodcastPlayer;
    const { autoplay = true, seekTo = null } = options;

    // Save position of previous episode before switching
    if (this.currentPodcast && String(this.currentPodcast.id) !== String(episode.id)) {
      this.persistPodcastPosition(true);
    }

    const audio = this.initPodcastAudio();
    const isSameEpisode = this.currentPodcast && String(this.currentPodcast.id) === String(episode.id);
    const savedPos = playerLib ? playerLib.getEpisodePosition(undefined, episode.id) : 0;
    const targetTime = seekTo !== null ? seekTo : savedPos;

    this.currentPodcast = {
      ...episode,
      chapters: playerLib ? playerLib.normalizeChapters(episode.chapters) : [],
    };
    playerLib?.saveLastEpisode(undefined, this.currentPodcast);

    if (!isSameEpisode || audio.src !== episode.audio_url) {
      this._pendingPodcastSeek = targetTime > 0 ? targetTime : null;
      audio.src = episode.audio_url;
      audio.playbackRate = this.podcastSpeed;
      if (targetTime > 0 && audio.readyState >= 1) {
        const clamped = playerLib ? playerLib.clampSeekTime(targetTime, audio.duration) : targetTime;
        this._pendingPodcastSeek = null;
        try {
          audio.currentTime = clamped;
        } catch {
          // Will apply on loadedmetadata.
        }
      }
    } else if (seekTo !== null) {
      this.seekPodcastTo(seekTo);
    }

    // Show docked mini-player and recalculate bottom spacing
    const miniPlayer = document.getElementById('podcast-mini-player');
    if (miniPlayer) {
      miniPlayer.classList.remove('hidden');
      this.syncBottomBarHeights();
    }

    this.updateMediaSessionMetadata();
    this.registerMediaSessionHandlers();
    this.refreshPodcastCards();
    this.syncPodcastUI();

    if (autoplay) {
      this.pauseReadingTtsIfPlaying();
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          this.podcastPlaying = false;
          this.syncPodcastUI();
        });
      }
      window.StashAnalytics?.capture('podcast_played', { episode_id: episode.id });
    }
  }

  pauseReadingTtsIfPlaying() {
    if (this.audio && this.isPlaying) {
      this.audio.pause();
      this.isPlaying = false;
      this.updatePlayButton();
    }
  }

  togglePodcastPlayback() {
    if (!this.currentPodcast) return;
    const audio = this.initPodcastAudio();
    if (this.podcastPlaying || !audio.paused) {
      audio.pause();
      this.podcastPlaying = false;
      this.persistPodcastPosition(true);
      this.syncPodcastUI();
    } else {
      this.pauseReadingTtsIfPlaying();
      audio.playbackRate = this.podcastSpeed;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          this.podcastPlaying = false;
          this.syncPodcastUI();
        });
      }
    }
  }

  pausePodcastPlayback() {
    if (!this.podcastAudio) return;
    if (this.podcastPlaying || !this.podcastAudio.paused) {
      this.podcastAudio.pause();
      this.podcastPlaying = false;
      this.persistPodcastPosition(true);
      this.syncPodcastUI();
    }
  }

  getPodcastDuration() {
    const audioDur = this.podcastAudio?.duration;
    if (Number.isFinite(audioDur) && audioDur > 0) return audioDur;
    const epDur = Number(this.currentPodcast?.duration_seconds);
    return Number.isFinite(epDur) && epDur > 0 ? epDur : 0;
  }

  seekPodcastBy(deltaSeconds) {
    if (!this.currentPodcast || !this.podcastAudio) return;
    const base = this._pendingPodcastSeek !== null
      ? this._pendingPodcastSeek
      : (Number.isFinite(this.podcastAudio.currentTime) ? this.podcastAudio.currentTime : 0);
    this.seekPodcastTo(base + deltaSeconds);
    this.persistPodcastPosition(true);
  }

  seekPodcastTo(seconds) {
    if (!this.currentPodcast || !this.podcastAudio) return;
    const playerLib = window.StashPodcastPlayer;
    const duration = this.getPodcastDuration();
    const clamped = playerLib ? playerLib.clampSeekTime(seconds, duration) : Math.max(0, seconds);
    if (this.podcastAudio.readyState >= 1) {
      this._pendingPodcastSeek = null;
      try {
        this.podcastAudio.currentTime = clamped;
      } catch {
        this._pendingPodcastSeek = clamped;
      }
    } else {
      this._pendingPodcastSeek = clamped;
    }
    this.syncPodcastUI();
    this.updateMediaSessionPositionState();
  }

  setPodcastSpeed(speed) {
    const playerLib = window.StashPodcastPlayer;
    const normalized = playerLib ? playerLib.savePreferredSpeed(undefined, speed) : (parseFloat(speed) || 1);
    this.podcastSpeed = normalized;
    if (this.podcastAudio) {
      this.podcastAudio.playbackRate = normalized;
    }
    this.syncPodcastUI();
    this.updateMediaSessionPositionState();
  }

  dismissPodcastPlayer(options = {}) {
    const { clearLast = true } = options;
    if (this.podcastAudio) {
      this.persistPodcastPosition(true);
      this.podcastAudio.pause();
      this.podcastAudio.removeAttribute('src');
      this.podcastAudio.load();
    }
    this.podcastPlaying = false;
    this.currentPodcast = null;
    this._pendingPodcastSeek = null;
    if (clearLast) {
      window.StashPodcastPlayer?.clearLastEpisode();
    }
    const miniPlayer = document.getElementById('podcast-mini-player');
    if (miniPlayer) {
      miniPlayer.classList.add('hidden');
      this.syncBottomBarHeights();
    }
    this.updateMediaSessionPlaybackState('none');
    this.refreshPodcastCards();
  }

  persistPodcastPosition(force = false) {
    if (!this.currentPodcast || !this.podcastAudio) return;
    const now = Date.now();
    if (!force && now - this._lastPodcastPositionSaveAt < 5000) return;
    this._lastPodcastPositionSaveAt = now;
    const current = this._pendingPodcastSeek !== null
      ? this._pendingPodcastSeek
      : this.podcastAudio.currentTime;
    const duration = this.getPodcastDuration();
    window.StashPodcastPlayer?.saveEpisodePosition(undefined, this.currentPodcast.id, current, duration);
  }

  syncPodcastUI() {
    const ep = this.currentPodcast;
    if (!ep) return;
    const playerLib = window.StashPodcastPlayer;
    const duration = this.getPodcastDuration();
    const current = this._pendingPodcastSeek !== null
      ? this._pendingPodcastSeek
      : (Number.isFinite(this.podcastAudio?.currentTime) ? this.podcastAudio.currentTime : 0);
    const pct = duration > 0 ? Math.min(100, Math.max(0, (current / duration) * 100)) : 0;
    const elapsedText = playerLib ? playerLib.formatTime(current) : this.formatTime(current);
    const remainingText = playerLib ? playerLib.formatRemaining(current, duration) : '-0:00';

    // 1. Update docked mini-player
    const titleEl = document.getElementById('mini-player-title');
    if (titleEl) titleEl.textContent = ep.title || 'Untitled Episode';

    const artEl = document.getElementById('mini-player-artwork');
    const artFallback = document.getElementById('mini-player-artwork-fallback');
    if (artEl && artFallback) {
      const safeArt = ep.artwork_url ? this.safeImageUrl(ep.artwork_url) : '';
      if (safeArt) {
        if (artEl.getAttribute('src') !== safeArt) artEl.setAttribute('src', safeArt);
        artEl.classList.remove('hidden');
        artFallback.classList.add('hidden');
      } else {
        artEl.classList.add('hidden');
        artFallback.classList.remove('hidden');
      }
    }

    const elapsedEl = document.getElementById('mini-player-elapsed');
    if (elapsedEl) elapsedEl.textContent = elapsedText;
    const remainingEl = document.getElementById('mini-player-remaining');
    if (remainingEl) remainingEl.textContent = remainingText;

    const progressEl = document.getElementById('mini-player-progress');
    if (progressEl) progressEl.style.width = `${pct.toFixed(2)}%`;

    const scrubEl = document.getElementById('mini-player-scrub');
    if (scrubEl) {
      scrubEl.max = String(Math.max(1, Math.floor(duration || 100)));
      scrubEl.value = String(Math.floor(current));
    }

    const playBtn = document.getElementById('mini-player-play');
    if (playBtn) {
      playBtn.setAttribute('aria-label', this.podcastPlaying ? 'Pause' : 'Play');
      playBtn.setAttribute('title', this.podcastPlaying ? 'Pause' : 'Play');
      playBtn.querySelector('.play-icon')?.classList.toggle('hidden', this.podcastPlaying);
      playBtn.querySelector('.pause-icon')?.classList.toggle('hidden', !this.podcastPlaying);
    }

    const speedSel = document.getElementById('mini-player-speed');
    if (speedSel && String(speedSel.value) !== String(this.podcastSpeed)) {
      speedSel.value = String(this.podcastSpeed);
    }

    // 2. Update active episode card in-place (if currently viewing Podcasts)
    const activeCard = document.querySelector(`.podcast-episode--active[data-episode-id="${CSS.escape(String(ep.id))}"]`);
    if (!activeCard) return;

    const statusPill = activeCard.querySelector('[data-podcast-status]');
    if (statusPill) {
      statusPill.classList.toggle('is-playing', this.podcastPlaying);
      const textEl = statusPill.querySelector('.podcast-status-text');
      if (textEl) textEl.textContent = this.podcastPlaying ? 'Playing' : 'Paused';
    }

    const cardPlayBtn = activeCard.querySelector('.podcast-play-btn');
    if (cardPlayBtn) {
      cardPlayBtn.setAttribute('aria-label', this.podcastPlaying ? 'Pause' : 'Play');
      cardPlayBtn.querySelector('.play-icon')?.classList.toggle('hidden', this.podcastPlaying);
      cardPlayBtn.querySelector('.pause-icon')?.classList.toggle('hidden', !this.podcastPlaying);
    }

    const cardProgress = activeCard.querySelector('[data-card-progress]');
    if (cardProgress) cardProgress.style.width = `${pct.toFixed(2)}%`;

    const cardScrub = activeCard.querySelector('.podcast-card-scrub');
    if (cardScrub) {
      cardScrub.max = String(Math.max(1, Math.floor(duration || 100)));
      cardScrub.value = String(Math.floor(current));
    }

    const cardElapsed = activeCard.querySelector('[data-card-elapsed]');
    if (cardElapsed) cardElapsed.textContent = elapsedText;

    const cardRemaining = activeCard.querySelector('[data-card-remaining]');
    if (cardRemaining) cardRemaining.textContent = remainingText;

    const cardSpeed = activeCard.querySelector('.podcast-card-speed');
    if (cardSpeed && String(cardSpeed.value) !== String(this.podcastSpeed)) {
      cardSpeed.value = String(this.podcastSpeed);
    }

    // Highlight active chapter row
    const chapters = ep.chapters || [];
    if (chapters.length > 0 && playerLib) {
      const activeIdx = playerLib.getActiveChapterIndex(chapters, current);
      activeCard.querySelectorAll('.podcast-chapter-row').forEach((row) => {
        const isCurrent = Number(row.dataset.chapterIndex) === activeIdx;
        row.classList.toggle('podcast-chapter-row--active', isCurrent);
        if (isCurrent) {
          row.setAttribute('aria-current', 'true');
        } else {
          row.removeAttribute('aria-current');
        }
      });
    }
  }

  updateMediaSessionMetadata() {
    if (!('mediaSession' in navigator) || typeof MediaMetadata !== 'function' || !this.currentPodcast) return;
    try {
      const ep = this.currentPodcast;
      const artwork = [];
      const safeArt = ep.artwork_url ? this.safeImageUrl(ep.artwork_url) : '';
      if (safeArt) {
        artwork.push({ src: safeArt, sizes: '512x512', type: 'image/png' });
      } else {
        artwork.push({ src: 'icons/icon512.png', sizes: '512x512', type: 'image/png' });
      }
      navigator.mediaSession.metadata = new MediaMetadata({
        title: ep.title || 'Listen Later Episode',
        artist: 'Stash Listen Later',
        album: 'Stash Podcasts',
        artwork,
      });
    } catch {
      // Ignore MediaMetadata errors on unsupported browsers.
    }
  }

  updateMediaSessionPlaybackState(state) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      // Ignore unsupported property writes.
    }
  }

  updateMediaSessionPositionState() {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
    const duration = this.getPodcastDuration();
    if (!Number.isFinite(duration) || duration <= 0) return;
    const pos = this._pendingPodcastSeek !== null
      ? this._pendingPodcastSeek
      : (Number.isFinite(this.podcastAudio?.currentTime) ? this.podcastAudio.currentTime : 0);
    const clampedPos = Math.min(duration, Math.max(0, pos));
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: this.podcastSpeed || 1,
        position: clampedPos,
      });
    } catch {
      // Ignore setPositionState errors on browsers with strict validation.
    }
  }

  registerMediaSessionHandlers() {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setActionHandler !== 'function') return;
    const handlers = {
      play: () => {
        if (!this.podcastPlaying) this.togglePodcastPlayback();
      },
      pause: () => {
        this.pausePodcastPlayback();
      },
      seekbackward: (details) => {
        const offset = details && Number.isFinite(details.seekOffset) ? details.seekOffset : 15;
        this.seekPodcastBy(-offset);
      },
      seekforward: (details) => {
        const offset = details && Number.isFinite(details.seekOffset) ? details.seekOffset : 30;
        this.seekPodcastBy(offset);
      },
      seekto: (details) => {
        if (details && Number.isFinite(details.seekTime)) {
          this.seekPodcastTo(details.seekTime);
          this.persistPodcastPosition(true);
        }
      },
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // Some browsers do not support every action handler.
      }
    }
  }

  /**
   * Builds the subscribe/manage block shown at the top of the Podcasts tab.
   *
   * Not subscribed: a single opt-in button (podcast_feeds.subscribed
   * defaults false — a friend who never turns this on costs no Gemini quota
   * or storage). Subscribed: one-tap links for the two apps with a
   * documented "subscribe to this feed URL" scheme, plus a manual copy-link
   * fallback for every other app.
   *
   * Spotify is deliberately not offered here: unlike Apple Podcasts and
   * Pocket Casts, it has no way to subscribe to an arbitrary/private RSS
   * feed at all — not a missing deep link, a platform limitation (confirmed
   * against Spotify's own support docs and community threads, Aug 2026). A
   * link promising "Add to Spotify" would just fail.
   *
   * `feed` may be null if the podcast_feeds row genuinely doesn't exist yet
   * (it should — a trigger creates one at sign-up — but this must not throw
   * if that ever isn't true).
   */
  buildPodcastSubscribeBlock(feed) {
    if (!feed || !feed.token) {
      return '<p class="podcasts-feed-error">Couldn’t load your podcast feed. Try reloading.</p>';
    }

    const feedUrl = `${CONFIG.SUPABASE_URL}/functions/v1/podcast-rss?token=${feed.token}`;

    if (!feed.subscribed) {
      return `
        <div class="podcast-subscribe">
          <button type="button" class="btn primary" onclick="window.stashApp.subscribeToPodcast()">
            🎙️ Make me a daily podcast
          </button>
        </div>`;
    }

    // podcast:// (Apple Podcasts) and pktc://subscribe/ (Pocket Casts) are
    // both documented "open this app and subscribe to this feed" schemes;
    // the copy-link button is the fallback for every other app.
    const bareUrl = feedUrl.replace(/^https?:\/\//, '');
    const appleUrl = `podcast://${bareUrl}`;
    const pocketCastsUrl = `pktc://subscribe/${bareUrl}`;
    return `
      <div class="podcast-subscribe podcast-subscribe-active">
        <a class="btn primary" href="${this.escapeHtml(appleUrl)}">🎧 Add to Apple Podcasts</a>
        <a class="btn primary" href="${this.escapeHtml(pocketCastsUrl)}">🎧 Add to Pocket Casts</a>
        <button type="button" class="btn secondary" onclick="window.stashApp.copyFeedLink('${feedUrl}')">
          🔗 Copy feed link
        </button>
      </div>
      <p class="podcasts-feed-note">Using Spotify? It can't subscribe to a private feed like this one — copy the link above and use a different podcast app.</p>`;
  }

  async subscribeToPodcast() {
    const { error } = await this.supabase
      .from('podcast_feeds')
      .update({ subscribed: true })
      .eq('user_id', this.user.id);

    if (error) {
      console.error('Failed to subscribe to podcast:', error);
      this.showToast("Unable to turn on your podcast. Try again.", null, true);
      return;
    }

    this.showToast('Podcast turned on! Your first episode arrives tomorrow morning.');
    this.loadPodcasts();
  }

  // "Make an episode now" — asks the `request-podcast` Edge Function to run
  // the generation workflow for just this user. The function rate-limits per
  // user (a few per rolling 24h), so a 429 here is expected, not an error.
  async requestPodcastNow(btnEl) {
    const btn = btnEl || document.getElementById('podcast-make-now-btn');
    if (btn && btn.dataset.busy === '1') return;
    if (btn) {
      btn.dataset.busy = '1';
      btn.disabled = true;
      btn.textContent = '⏳ Starting…';
    }
    let succeeded = false;
    try {
      const token = await this.getAccessToken();
      if (!token) throw new Error('no-session');
      const res = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/request-podcast`, {
        method: 'POST',
        headers: { apikey: CONFIG.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
      });
      const body = await res.json().catch(() => ({}));

      if (res.ok) {
        succeeded = true;
        window.StashAnalytics?.capture('podcast_ondemand_requested', {
          remaining: typeof body.remaining === 'number' ? body.remaining : null,
        });
        this.showToast(
          typeof body.remaining === 'number'
            ? `On it! Your episode shows up here in a few minutes — ${body.remaining} more today.`
            : 'On it! Your episode will show up here in a few minutes.',
        );
        if (btn) btn.textContent = '⏳ Generating…'; // stays disabled: one run at a time
        return;
      }

      if (res.status === 429) {
        this.showToast(body.error || "You've hit the limit for on-demand episodes. Try again later.", null, true);
      } else {
        this.showToast(body.error || "Couldn't start an episode just now — try again in a bit.", null, true);
      }
    } catch (e) {
      console.error('requestPodcastNow failed:', e);
      this.showToast(
        e && e.message === 'no-session'
          ? 'Please sign in again to make an episode.'
          : "Couldn't start an episode — check your connection and try again.",
        null,
        true,
      );
    } finally {
      if (btn && !succeeded) {
        btn.dataset.busy = '';
        btn.disabled = false;
        btn.textContent = '🎙️ Make an episode now';
      }
    }
  }

  async copyFeedLink(url) {
    try {
      await navigator.clipboard.writeText(url);
      this.showToast('Feed link copied!');
    } catch (e) {
      // iOS/Safari clipboard writes can be blocked outside a direct user
      // gesture; this button click is one, but fail safe either way rather
      // than leaving the tap silently do nothing.
      console.error('Could not copy feed link:', e);
      this.showToast("Couldn't copy — long-press the link above to copy it manually.", null, true);
    }
  }

  async search(query) {
    // No session (STASH-N): the 300ms debounce can fire before sign-in has
    // resolved or just after a sign-out, and the query below reads
    // this.user.id. There is no library to search in either case.
    if (!this.user) return;

    if (!query.trim()) {
      this.loadSaves(); // resets searchActive back to false
      return;
    }

    this.searchActive = true;
    // search_saves() returns setof saves (select *) — restricting the
    // client-side select to the list columns (no `content`) keeps a search
    // just as light as a normal page load; the reading pane fetches the
    // body on demand either way (see openReadingPane/getSaveContent).
    const { data } = await this.supabase
      .rpc('search_saves', {
        search_query: query,
        user_uuid: this.user.id,
      })
      .select(this.SAVES_LIST_COLUMNS);

    this.saves = data || [];
    // query_length lets zero-result rate ignore half-typed stubs: search runs
    // on a 300ms debounce, so "re" → "rea" → "reading" each emit an event and
    // the early ones are usually zero-result through no fault of the search.
    window.StashAnalytics?.capture('search_performed', {
      result_count: this.saves.length,
      query_length: query.trim().length,
    });
    this.renderSaves();
  }

  openReadingPane(save) {
    this.currentSave = save;
    const pane = document.getElementById('reading-pane');

    // Stop any existing audio
    this.stopAudio();

    document.getElementById('reading-title').textContent = save.title || 'Untitled';
    document.getElementById('reading-meta').innerHTML = `
      ${save.site_name || ''} ${save.author ? `· ${save.author}` : ''} · ${new Date(save.created_at).toLocaleDateString()}
    `;

    this.updateAudioIndicator(save);

    // The list view no longer fetches `content` (see SAVES_LIST_COLUMNS) —
    // most `save` objects arrive here with only `excerpt`. Render whatever's
    // already on hand immediately (never block opening the pane on a
    // network round-trip), then fetch the full body in the background and
    // swap it in once it lands.
    this.renderReadingBody(save, save.content);
    if (!save.highlight && typeof save.content !== 'string') {
      this.loadFullSaveContent(save);
    }

    document.getElementById('open-original-btn').href = save.url || '#';

    // If we're offline and this article's images weren't fully downloaded
    // ahead of time, say so rather than letting broken image icons be the
    // only signal something's missing.
    if (!navigator.onLine && window.StashDB) {
      window.StashDB.getOfflineStatus(save.id).then(status => {
        if (!status || !status.allCached) {
          this.showToast("Some images may not be available offline");
        }
      }).catch(() => {});
    }

    // Update button states
    this.updateArchiveButton(save.is_archived);

    // Show the percent already read from a previous session.
    const initialPercent = Math.min(Math.max(save.read_percent || 0, 0), 100);
    this.updateReadingProgressDisplay(initialPercent);
    // Milestones already passed in a previous session shouldn't refire here.
    this.readMilestonesFired = new Set([25, 50, 75, 100].filter(m => initialPercent >= m));
    // Stamp the open so article_read_progress can report dwell time — a
    // milestone reached in 2 seconds is a scroll-to-bottom flick, not a read.
    this.readingPaneOpenedAt = Date.now();
    window.StashAnalytics?.capture('article_opened', {
      save_id: save.id,
      view: this.currentView,
      has_audio: !!save.audio_url,
      word_count: this.wordCount(save),
    });

    pane.classList.remove('hidden');
    pane.classList.remove('chrome-hidden');
    this.lastReadingScrollTop = 0;
    // Add open class for mobile slide-in animation
    requestAnimationFrame(() => {
      pane.classList.add('open');
      this.restoreReadingScrollPosition(initialPercent);
    });

    // Push a history entry so the Android back gesture closes the reading
    // pane instead of falling through to the OS and exiting the app.
    history.pushState({ stashView: 'reading' }, '');
  }

  // Resumes roughly where the reader left off. Pulled out of openReadingPane
  // so it can also be re-run once the full article body swaps in (see
  // loadFullSaveContent) — the excerpt rendered at open time is usually too
  // short for scrollHeight to reflect a meaningful position.
  restoreReadingScrollPosition(percent) {
    const readingContent = document.getElementById('reading-content');
    if (!readingContent || percent <= 0) return;
    const scrollHeight = readingContent.scrollHeight - readingContent.clientHeight;
    if (scrollHeight > 0) {
      readingContent.scrollTop = (percent / 100) * scrollHeight;
    }
  }

  // Shows the audio player if TTS audio is ready, the "making" indicator only
  // while a request is really running, a button to ask for audio if there's
  // enough text, or nothing (highlights, short content, or content not loaded
  // yet — re-checked once loadFullSaveContent() resolves).
  updateAudioIndicator(save) {
    const hasText = !save.highlight && (save.content || '').length > 100;
    let state = 'none';
    if (save.audio_url) state = 'ready';
    else if (this.isAudioRequestPending(save.id)) state = 'pending';
    else if (hasText) state = 'available';

    const show = (id, visible) => document.getElementById(id).classList.toggle('hidden', !visible);
    show('audio-player', state === 'ready');
    show('audio-generating', state === 'pending');
    show('audio-request-btn', state === 'available');

    this.stopAudioPolling();
    if (state === 'ready') this.initAudio(save.audio_url);
    if (state === 'pending') this.startAudioPolling(save);
  }

  // Request times live in localStorage so that closing the article or the app
  // during the wait doesn't bring the button back.
  audioRequestKey(saveId) {
    return `stash-audio-request-${saveId}`;
  }

  isAudioRequestPending(saveId) {
    const key = this.audioRequestKey(saveId);
    const requestedAt = Number(localStorage.getItem(key));
    if (!requestedAt) return false;
    if (Date.now() - requestedAt < this.AUDIO_REQUEST_TIMEOUT_MS) return true;
    localStorage.removeItem(key);
    return false;
  }

  async requestArticleAudio() {
    const save = this.currentSave;
    if (!save || this.isAudioRequestPending(save.id)) return;

    localStorage.setItem(this.audioRequestKey(save.id), String(Date.now()));
    this.updateAudioIndicator(save);

    let message = "Couldn't start the audio. Check your connection and try again.";
    try {
      const token = await this.getAccessToken();
      if (!token) {
        message = 'Please sign in again to make audio.';
        throw new Error('no-session');
      }
      const res = await fetch(`${CONFIG.SUPABASE_URL}/functions/v1/request-article-audio`, {
        method: 'POST',
        headers: {
          apikey: CONFIG.SUPABASE_ANON_KEY,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ saveId: save.id }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        message = body.error || "Couldn't start the audio. Try again in a bit.";
        throw new Error(`request-article-audio returned ${res.status}`);
      }
      window.StashAnalytics?.capture('article_audio_requested', { save_id: save.id });
      if (body.audio_url) this.applyArticleAudio(save, body.audio_url);
    } catch (e) {
      console.error('requestArticleAudio failed:', e);
      localStorage.removeItem(this.audioRequestKey(save.id));
      if (this.currentSave === save) this.updateAudioIndicator(save);
      this.showToast(message, null, true);
    }
  }

  // Updates only the audio controls, so the reader keeps their place.
  applyArticleAudio(save, audioUrl) {
    save.audio_url = audioUrl;
    localStorage.removeItem(this.audioRequestKey(save.id));
    if (this.currentSave === save) this.updateAudioIndicator(save);
  }

  // Backup for the realtime channel, which drops while a phone is locked.
  startAudioPolling(save) {
    this.audioPollTimer = setInterval(async () => {
      if (!this.isAudioRequestPending(save.id)) {
        this.updateAudioIndicator(save);
        this.showToast("The audio didn't finish. Try again.", null, true);
        return;
      }
      const { data } = await this.supabase
        .from('saves')
        .select('audio_url')
        .eq('id', save.id)
        .single();
      if (data?.audio_url && !save.audio_url) this.applyArticleAudio(save, data.audio_url);
    }, this.AUDIO_POLL_INTERVAL_MS);
  }

  stopAudioPolling() {
    clearInterval(this.audioPollTimer);
    this.audioPollTimer = null;
  }

  // Renders the reading pane body from whatever text is available: the full
  // article, falling back to the excerpt, falling back to a "couldn't fetch"
  // placeholder. `content` is passed explicitly (rather than always reading
  // `save.content`) so the same renderer serves both the immediate render in
  // openReadingPane and the swap-in once loadFullSaveContent resolves.
  renderReadingBody(save, content) {
    const body = document.getElementById('reading-body');
    if (save.highlight) {
      body.innerHTML = `
        <blockquote style="font-style: italic; background: #fef3c7; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
          "${this.escapeHtml(save.highlight)}"
        </blockquote>
        <p><a href="${this.escapeHtml(save.url)}" target="_blank" rel="noopener" style="color: var(--primary);">View original →</a></p>
      `;
    } else if (content || save.excerpt) {
      body.innerHTML = this.renderMarkdown(content || save.excerpt);
      this.prepareArticleImages(body);
    } else {
      body.innerHTML = `
        <div class="reading-empty">
          <p>We couldn't fetch this article's content.</p>
          <a href="${this.escapeHtml(save.url) || '#'}" target="_blank" rel="noopener" class="btn primary">View Original</a>
        </div>
      `;
    }
  }

  // Article text is fetched once per save, ever: this checks the on-device
  // content cache first, then falls back to a single-row Supabase fetch (only
  // `content` — everything else is already on `save` from the list query),
  // and writes the result back to the cache. See also preloadOfflineArticles,
  // which does the same fetch+cache ahead of time for recent saves so most
  // opens hit the cache and skip the network entirely.
  async getSaveContent(save) {
    if (typeof save.content === 'string') return save.content;
    if (window.StashDB?.getArticleContent) {
      try {
        const cached = await window.StashDB.getArticleContent(save.id);
        if (typeof cached === 'string') return cached;
      } catch (e) { /* fall through to a network fetch */ }
    }
    if (!navigator.onLine) return null;
    try {
      const { data, error } = await this.supabase
        .from('saves')
        .select('content')
        .eq('id', save.id)
        .single();
      if (error || !data) return null;
      const content = data.content || '';
      window.StashDB?.saveArticleContent?.(save.id, content).catch(() => {});
      return content;
    } catch (e) {
      return null;
    }
  }

  // Background fetch+swap for the reading pane opened in openReadingPane.
  // Bails out quietly if the user has since closed/switched articles, or if
  // nothing came back (offline with no cache, or the fetch failed).
  async loadFullSaveContent(save) {
    const content = await this.getSaveContent(save);
    if (!content || this.currentSave !== save) return;

    save.content = content;
    this.renderReadingBody(save, content);
    if (!save.audio_url) this.updateAudioIndicator(save);

    // The excerpt-based render usually didn't have enough height to resume
    // scroll position correctly — try again now that the full body is in.
    const percent = Math.min(Math.max(save.read_percent || 0, 0), 100);
    if (percent > 0 && document.getElementById('reading-content')?.scrollTop === 0) {
      this.restoreReadingScrollPosition(percent);
    }
  }

  closeReadingPane({ fromPopState = false } = {}) {
    const pane = document.getElementById('reading-pane');
    pane.classList.remove('open');
    pane.classList.remove('chrome-hidden');
    this.toggleReadingStylePopover(false);
    this.lastReadingScrollTop = 0;
    // Stop audio when closing
    this.stopAudio();
    this.stopAudioPolling();
    // Persist any progress made since the last debounced save before we
    // lose the reference to currentSave.
    this.flushReadingProgress();
    // Reset progress bar
    const progressFill = document.getElementById('reading-progress-fill');
    if (progressFill) progressFill.style.width = '0%';
    // Wait for animation on mobile before hiding
    setTimeout(() => {
      if (!pane.classList.contains('open')) {
        pane.classList.add('hidden');
      }
    }, 300);
    this.currentSave = null;

    // If closing wasn't already triggered by the back gesture (e.g. the
    // user tapped the close button), unwind the history entry we pushed
    // in openReadingPane so back-stack stays balanced.
    if (!fromPopState && history.state && history.state.stashView === 'reading') {
      history.back();
    }
  }

  // Reading Progress Bar
  updateReadingProgress() {
    const readingContent = document.getElementById('reading-content');
    if (!readingContent) return;

    const scrollTop = readingContent.scrollTop;
    const scrollHeight = readingContent.scrollHeight - readingContent.clientHeight;
    // If the article fits without scrolling, it's all on screen at once.
    const progress = scrollHeight > 0 ? (scrollTop / scrollHeight) * 100 : 100;

    this.updateReadingProgressDisplay(progress);
    const rounded = Math.round(Math.min(Math.max(progress, 0), 100));
    this.queueReadingProgressSave(rounded);
    this.captureReadMilestones(rounded);
  }

  // Fires 'article_read_progress' once per milestone (25/50/75/100%) per
  // reading-pane session, so scrolling back and forth doesn't double-count.
  // Milestones are driven purely by scroll position, so a fast flick to the
  // bottom fires all four at once — dwell_seconds and word_count ride along so
  // the North Star insight can require a plausible reading time (e.g.
  // percent = 75 AND dwell_seconds >= word_count / 10) rather than trusting a
  // raw scroll. Enriching beats suppressing: no genuine read is ever dropped.
  captureReadMilestones(percent) {
    if (!this.currentSave) return;
    if (!this.readMilestonesFired) this.readMilestonesFired = new Set();
    const dwellSeconds = this.readingPaneOpenedAt
      ? Math.round((Date.now() - this.readingPaneOpenedAt) / 1000)
      : null;
    for (const milestone of [25, 50, 75, 100]) {
      if (percent >= milestone && !this.readMilestonesFired.has(milestone)) {
        this.readMilestonesFired.add(milestone);
        window.StashAnalytics?.capture('article_read_progress', {
          save_id: this.currentSave.id,
          percent: milestone,
          dwell_seconds: dwellSeconds,
          word_count: this.wordCount(this.currentSave),
        });
      }
    }
  }

  // Word count for a save, or null when there's no body text to count.
  // Shared by readingTime() (card reading-time line) and the
  // article_opened / article_read_progress analytics events.
  //
  // Prefers the stored `word_count` column (see the
  // 20260904220221_saves_word_count.sql migration, kept current by a DB trigger)
  // so this never has to re-split the full article text — the list view
  // doesn't even fetch `content` anymore (see SAVES_LIST_COLUMNS). Splitting
  // `save.content` is only a fallback for the moment right after a fresh
  // save/edit, before the row (and its trigger-computed word_count) has come
  // back from the server.
  wordCount(save) {
    if (!save) return null;
    if (Number.isFinite(save.word_count)) return save.word_count || null;
    const text = save.content || '';
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    return words || null;
  }

  // Updates the progress bar fill and the "N% read" label. Shared by the
  // live scroll handler and by openReadingPane (to show progress restored
  // from a previous session before any scrolling happens).
  updateReadingProgressDisplay(percent) {
    const progressFill = document.getElementById('reading-progress-fill');
    const progressLabel = document.getElementById('reading-progress-percent');
    const clamped = Math.min(Math.max(percent, 0), 100);

    if (progressFill) progressFill.style.width = `${clamped}%`;
    if (progressLabel) progressLabel.textContent = `${Math.round(clamped)}% read`;
  }

  // Debounce persisting scroll progress so we don't hit Supabase on every
  // scroll event; flushed immediately when the reading pane closes.
  queueReadingProgressSave(percent) {
    if (!this.currentSave) return;
    this.pendingReadPercent = percent;
    clearTimeout(this.readProgressSaveTimer);
    this.readProgressSaveTimer = setTimeout(() => {
      this.flushReadingProgress();
    }, 1000);
  }

  async flushReadingProgress() {
    clearTimeout(this.readProgressSaveTimer);
    const save = this.currentSave;
    const percent = this.pendingReadPercent;
    if (!save || percent === undefined || percent === save.read_percent) return;
    this.pendingReadPercent = undefined;

    save.read_percent = percent;
    const localSave = this.saves.find(s => s.id === save.id);
    if (localSave) localSave.read_percent = percent;
    window.StashDB.setReadPercent(save.id, percent);

    const { error } = await this.supabase
      .from('saves')
      .update({ read_percent: percent })
      .eq('id', save.id);

    if (error) console.error('Error saving reading progress:', error);
  }

  // Hide the reader header/progress bar/footer when scrolling down to read,
  // bring them back when scrolling up.
  updateReadingChromeVisibility() {
    const readingContent = document.getElementById('reading-content');
    const pane = document.getElementById('reading-pane');
    if (!readingContent || !pane) return;

    const scrollTop = readingContent.scrollTop;
    const delta = scrollTop - this.lastReadingScrollTop;
    const SCROLL_THRESHOLD = 8;
    const TOP_REVEAL_ZONE = 40;

    if (scrollTop < TOP_REVEAL_ZONE) {
      pane.classList.remove('chrome-hidden');
    } else if (delta > SCROLL_THRESHOLD) {
      pane.classList.add('chrome-hidden');
    } else if (delta < -SCROLL_THRESHOLD) {
      pane.classList.remove('chrome-hidden');
    }

    this.lastReadingScrollTop = scrollTop;
  }

  // Audio player methods
  async initAudio(url) {
    this.stopAudio();
    const save = this.currentSave;

    // Extract filename from URL and get a signed URL
    const filename = url.split('/').pop();
    const signedUrl = await this.getSignedAudioUrl(filename);
    // The reader closed or switched articles while the URL was loading.
    if (this.currentSave !== save) return;

    if (!signedUrl) {
      console.error('Failed to get signed URL for audio');
      return;
    }

    this.audio = new Audio(signedUrl);
    this.isPlaying = false;

    // Reset UI
    document.getElementById('audio-progress').style.width = '0%';
    document.getElementById('audio-current').textContent = '0:00';
    document.getElementById('audio-duration').textContent = '0:00';
    document.getElementById('audio-speed').value = '1';
    this.updatePlayButton();

    // Set up event listeners. Bind them to this element via a local, not
    // this.audio: stopAudio() nulls this.audio (and playAudio() replaces it),
    // but the old element can still fire a trailing timeupdate/loadedmetadata
    // afterwards, which used to throw "Cannot read properties of null".
    const audio = this.audio;

    audio.addEventListener('loadedmetadata', () => {
      if (this.audio !== audio) return;
      document.getElementById('audio-duration').textContent = this.formatTime(audio.duration);
    });

    audio.addEventListener('timeupdate', () => {
      if (this.audio !== audio || !audio.duration) return;
      const progress = (audio.currentTime / audio.duration) * 100;
      document.getElementById('audio-progress').style.width = `${progress}%`;
      document.getElementById('audio-current').textContent = this.formatTime(audio.currentTime);
    });

    audio.addEventListener('ended', () => {
      if (this.audio !== audio) return;
      this.isPlaying = false;
      this.updatePlayButton();
    });

    audio.addEventListener('error', (e) => {
      console.error('Audio error:', e);
    });
  }

  toggleAudioPlayback() {
    if (!this.audio) return;

    if (this.isPlaying) {
      this.audio.pause();
      this.isPlaying = false;
    } else {
      // Pause active podcast playback so reading-pane TTS and podcast audio
      // never overlap.
      this.pausePodcastPlayback();
      this.audio.play();
      this.isPlaying = true;
      window.StashAnalytics?.capture('audio_played', { save_id: this.currentSave?.id });
    }
    this.updatePlayButton();
  }

  stopAudio() {
    if (this.audio) {
      this.audio.pause();
      this.audio.src = '';
      this.audio = null;
      this.isPlaying = false;
      this.updatePlayButton();
    }
  }

  updatePlayButton() {
    const playIcon = document.querySelector('#audio-play-btn .play-icon');
    const pauseIcon = document.querySelector('#audio-play-btn .pause-icon');

    if (this.isPlaying) {
      playIcon.classList.add('hidden');
      pauseIcon.classList.remove('hidden');
    } else {
      playIcon.classList.remove('hidden');
      pauseIcon.classList.add('hidden');
    }
  }

  formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  async getSignedAudioUrl(path) {
    // Get a signed URL for the audio file (valid for 1 hour)
    const { data, error } = await this.supabase.storage
      .from('audio')
      .createSignedUrl(path, 3600);

    if (error) {
      console.error('Error getting signed URL:', error);
      return null;
    }
    return data.signedUrl;
  }

  // Reflect archived state on the reading-pane archive button. When already
  // archived the button un-archives, so it shows an "item lifting out of the
  // box" icon and reads as Unarchive.
  updateArchiveButton(isArchived) {
    const btn = document.getElementById('archive-btn');
    if (!btn) return;
    btn.classList.toggle('active', isArchived);
    btn.title = isArchived ? 'Unarchive' : 'Archive';
    btn.setAttribute('aria-label', isArchived ? 'Unarchive' : 'Archive');
    btn.innerHTML = isArchived
      ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 12v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-8"></path>
          <polyline points="8 6 12 2 16 6"></polyline>
          <line x1="12" y1="2" x2="12" y2="14"></line>
        </svg>`
      : `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="21 8 21 21 3 21 3 8"></polyline>
          <rect x="1" y="3" width="22" height="5"></rect>
        </svg>`;
  }

  async toggleArchive() {
    if (!this.currentSave) return;

    const newValue = !this.currentSave.is_archived;
    await this.supabase
      .from('saves')
      .update({ is_archived: newValue })
      .eq('id', this.currentSave.id);

    this.currentSave.is_archived = newValue;
    this.updateArchiveButton(newValue);
    // Keep the offline cache in sync so the next render files this item correctly.
    window.StashDB.setArchived(this.currentSave.id, newValue);
    window.StashAnalytics?.capture(newValue ? 'save_archived' : 'save_unarchived', { via: 'reading_pane' });
    this.loadSaves();
    if (newValue) this.closeReadingPane();
  }

  async showStats() {
    const { data: saves } = await this.supabase
      .from('saves')
      .select('created_at, highlight, is_archived');

    const totalSaves = saves?.length || 0;
    const highlights = saves?.filter(s => s.highlight)?.length || 0;
    const articles = totalSaves - highlights;
    const archived = saves?.filter(s => s.is_archived)?.length || 0;

    // Group by month
    const byMonth = {};
    saves?.forEach(s => {
      const month = new Date(s.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short' });
      byMonth[month] = (byMonth[month] || 0) + 1;
    });

    // Render into the Settings stats sub-panel and reveal it
    document.getElementById('settings-list').classList.add('hidden');
    const statsPanel = document.getElementById('settings-stats');
    statsPanel.classList.remove('hidden');
    statsPanel.innerHTML = `
      <div class="stats-container">
        <div class="stats-header">
          <button class="btn secondary" id="stats-back-btn">← Back</button>
          <h2>Your Stats</h2>
        </div>

        <div class="stats-cards">
          <div class="stat-card">
            <div class="stat-card-value">${totalSaves}</div>
            <div class="stat-card-label">Total Saves</div>
          </div>
          <div class="stat-card">
            <div class="stat-card-value">${articles}</div>
            <div class="stat-card-label">Articles</div>
          </div>
          <div class="stat-card">
            <div class="stat-card-value">${highlights}</div>
            <div class="stat-card-label">Highlights</div>
          </div>
          <div class="stat-card">
            <div class="stat-card-value">${archived}</div>
            <div class="stat-card-label">Archived</div>
          </div>
        </div>

        <div class="stats-section">
          <h3>Saves by Month</h3>
          <div style="display: flex; gap: 24px; flex-wrap: wrap; margin-top: 16px;">
            ${Object.entries(byMonth).slice(-6).map(([month, count]) => `
              <div>
                <div style="font-size: 24px; font-weight: 600; color: var(--primary);">${count}</div>
                <div style="font-size: 13px; color: var(--text-muted);">${month}</div>
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    `;

    // Back returns to the settings list
    document.getElementById('stats-back-btn').addEventListener('click', () => {
      statsPanel.classList.add('hidden');
      document.getElementById('settings-list').classList.remove('hidden');
    });
  }

  // Escapes for both text and attribute contexts. The old implementation set
  // .textContent and read back .innerHTML, which leaves quotes untouched — a
  // title or image URL containing a double quote could then break out of an
  // attribute and inject markup.
  escapeHtml(text) {
    if (!text) return '';
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Human-friendly host (e.g. "theverge.com") used as the publication source
  // when a save has no site_name.
  hostFromUrl(url) {
    if (!url) return '';
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  }

  // Estimate reading time from the saved article body at ~220 words/min.
  // Returns null when there's no content to estimate from, so the card can
  // simply omit the reading-time line rather than show a bogus value.
  readingTime(save) {
    const words = this.wordCount(save);
    if (!words) return null;
    return Math.max(1, Math.round(words / 220));
  }

  // Short "Jul 29" form of the article's original publish date, or null
  // when the source page didn't expose one.
  formattedPublishedDate(save) {
    if (!save.published_at) return null;
    const d = new Date(save.published_at);
    if (isNaN(d.getTime())) return null;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  // Deterministic gradient for the fallback thumbnail tile, derived from the
  // source/title so a given save always gets the same color.
  fallbackGradient(seed) {
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
      hash = (hash * 31 + seed.charCodeAt(i)) & 0xffffffff;
    }
    const hue = Math.abs(hash) % 360;
    return `linear-gradient(135deg, hsl(${hue} 62% 68%) 0%, hsl(${(hue + 40) % 360} 58% 52%) 100%)`;
  }

  // Article bodies carry the original page's <img> tags. Deferring the ones
  // below the fold keeps opening a long article cheap, and upgrading http://
  // sources avoids mixed content the browser would otherwise block.
  prepareArticleImages(root) {
    root.querySelectorAll('img').forEach((img) => {
      img.loading = 'lazy';
      img.decoding = 'async';
      const src = img.getAttribute('src') || '';
      if (/^http:\/\//i.test(src)) {
        img.setAttribute('src', src.replace(/^http:\/\//i, 'https://'));
      }
    });
  }

  // Image URLs come from third-party page metadata, so they are neither
  // trusted markup nor guaranteed to be https. Anything that is not http(s) is
  // dropped (the caller then draws a monogram tile), http:// is upgraded so the
  // https-served app does not request mixed content, and the result is escaped
  // for use inside a src attribute.
  safeImageUrl(url) {
    if (!url) return '';
    const trimmed = String(url).trim();
    // Protocol-relative URLs are common in scraped metadata and are https here.
    const absolute = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
    if (!/^https?:\/\//i.test(absolute)) return '';
    return this.escapeHtml(absolute.replace(/^http:\/\//i, 'https://'));
  }

  // Thumbnail markup for an article card: a broken-link icon when Stash
  // never managed to fetch any body text for the save (regardless of
  // whether an image_url happens to be present - a scrape failure often
  // still carries stray metadata), otherwise the real og:image when
  // present, or else a colored monogram tile using the source's first
  // letter (also the fallback when a present image URL fails to load).
  cardThumb(save) {
    if (!this.wordCount(save)) {
      return this.brokenImageTile();
    }
    const src = this.safeImageUrl(save.image_url);
    if (src) {
      const onerr = `this.closest('.save-card-thumb').innerHTML = window.stashApp.fallbackTile(this.dataset.seed, this.dataset.initial)`;
      const seed = this.escapeHtml(save.site_name || save.title || save.url || '');
      const initial = this.escapeHtml((save.site_name || save.title || '?').trim().charAt(0) || '?');
      // loading/decoding keep a long list from fetching every og:image at once:
      // these are full-size article images rendered into a 96x96 tile, so an
      // eager list of a few hundred saves pulled down tens of megabytes and
      // pushed Largest Contentful Paint far out. width/height match the CSS box
      // so the browser can reserve the space before the image arrives.
      return `<img src="${src}" alt="" width="96" height="96" loading="lazy" decoding="async" data-seed="${seed}" data-initial="${initial}" onerror="${onerr}">`;
    }
    return this.fallbackTile(save.site_name || save.title || save.url || '', (save.site_name || save.title || '?').trim().charAt(0) || '?');
  }

  fallbackTile(seed, initial) {
    return `<div class="save-card-thumb-fallback" style="background:${this.fallbackGradient(seed)}">${this.escapeHtml(initial)}</div>`;
  }

  // Broken-link icon shown in place of the article thumbnail when Stash
  // couldn't fetch the article's content (no body text was ever extracted).
  brokenImageTile() {
    return `<div class="save-card-thumb-broken"><svg viewBox="0 0 96 96" fill="currentColor"><path d="M24.2499 87.0563L28.0499 88.3563C29.1499 88.7563 30.3499 88.9563 31.4499 88.9563C36.1499 88.9563 40.4499 85.9563 41.9499 81.3563L48.2499 62.1563C49.8499 57.3563 47.9499 52.0563 43.6499 49.3563C42.2499 48.4563 40.3499 48.8563 39.5499 50.2563C38.6499 51.6563 39.0499 53.5563 40.4499 54.3563C42.4499 55.5563 43.2499 58.0563 42.5499 60.2563L36.2499 79.4563C35.3499 82.1563 32.5499 83.5563 29.8499 82.6563L26.0499 81.3563C23.3499 80.4563 21.9499 77.6563 22.7499 74.9563L29.0499 55.7563C29.7499 53.5563 31.8499 52.1563 34.2499 52.2563C35.9499 52.3563 37.3499 51.1563 37.4499 49.4563C37.5499 47.7563 36.3499 46.3563 34.6499 46.2563C29.5499 45.9563 24.9499 49.0563 23.4499 53.8563L17.1499 73.0563C15.2499 78.8563 18.4499 85.1563 24.2499 87.0563Z"/><path d="M77.15 10.3563C72.85 5.95631 65.85 5.95631 61.45 10.2563L47.25 24.5563C43.65 28.1563 42.95 33.6563 45.55 38.0563C46.35 39.4563 48.25 39.9563 49.65 39.1563C51.05 38.3563 51.55 36.4563 50.75 35.0563C49.55 33.0563 49.85 30.5563 51.55 28.8563L65.85 14.5563C67.85 12.5563 71.05 12.5563 73.05 14.5563L75.95 17.4563C76.95 18.4563 77.45 19.6563 77.45 21.0563C77.45 22.4563 76.95 23.6563 75.95 24.6563L61.55 38.9563C59.95 40.5563 57.35 40.9563 55.35 39.7563C53.95 38.9563 52.05 39.3563 51.25 40.8563C50.45 42.2563 50.85 44.1563 52.35 44.9563C54.15 45.9563 56.05 46.4563 57.95 46.4563C60.85 46.4563 63.65 45.3563 65.75 43.2563L80.05 28.8563C82.15 26.7563 83.25 23.9563 83.25 21.0563C83.25 18.0563 82.05 15.3563 79.95 13.2563L77.15 10.3563Z"/><path d="M21.95 14.4563C20.75 13.2563 18.85 13.2563 17.75 14.4563C16.55 15.6563 16.55 17.5563 17.75 18.6563L31.25 32.1563C31.85 32.7563 32.65 33.0563 33.35 33.0563C34.05 33.0563 34.85 32.7563 35.45 32.1563C36.65 30.9563 36.65 29.0563 35.45 27.9563L21.95 14.4563Z"/><path d="M36.75 12.5563V25.5563C36.75 27.2563 38.05 28.5563 39.75 28.5563C41.45 28.5563 42.75 27.2563 42.75 25.5563V12.5563C42.75 10.8563 41.45 9.5563 39.75 9.5563C38.05 9.5563 36.75 10.9563 36.75 12.5563Z"/><path d="M31.75 35.5563C31.75 33.8563 30.45 32.5563 28.75 32.5563H15.75C14.05 32.5563 12.75 33.8563 12.75 35.5563C12.75 37.2563 14.05 38.5563 15.75 38.5563H28.75C30.45 38.5563 31.75 37.2563 31.75 35.5563Z"/></svg></div>`;
  }

  renderMarkdown(text) {
    if (!text) return '';

    // Configure marked for safe rendering
    if (typeof marked !== 'undefined') {
      marked.setOptions({
        breaks: true,  // Convert \n to <br>
        gfm: true,     // GitHub Flavored Markdown
      });

      try {
        return marked.parse(text);
      } catch (e) {
        console.error('Markdown parse error:', e);
        // Fallback to escaped plain text
        return `<div style="white-space: pre-wrap;">${this.escapeHtml(text)}</div>`;
      }
    }

    // Fallback if marked isn't loaded
    return `<div style="white-space: pre-wrap;">${this.escapeHtml(text)}</div>`;
  }

  // Add URL Methods (manually ingest a single link from the home page)
  showAddUrlModal() {
    this.resetAddUrlModal();
    this.openModal(document.getElementById('add-url-modal'), {
      focusEl: document.getElementById('add-url-url'),
      onClose: () => this.hideAddUrlModal(),
    });
  }

  hideAddUrlModal() {
    if (this.addUrlRunning) return;
    this.closeModal(document.getElementById('add-url-modal'));
  }

  async pasteUrlFromClipboard() {
    const input = document.getElementById('add-url-url');
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        input.value = window.StashSave.extractUrlFromText(text) || text.trim();
        input.focus();
      }
    } catch (error) {
      console.error('Error reading clipboard:', error);
      const status = document.getElementById('add-url-status');
      status.textContent = "Couldn't read clipboard. Paste manually with your keyboard.";
      status.className = 'digest-status error';
      status.classList.remove('hidden');
    }
  }

  resetAddUrlModal() {
    this.addUrlRunning = false;
    document.getElementById('add-url-url').value = '';
    document.getElementById('add-url-status').classList.add('hidden');

    const saveBtn = document.getElementById('add-url-save-btn');
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save';
  }

  async saveUrlManually() {
    const status = document.getElementById('add-url-status');
    const saveBtn = document.getElementById('add-url-save-btn');
    const input = document.getElementById('add-url-url');
    const raw = input.value.trim();
    // Belt-and-suspenders: if a URL still made it through surrounded by other
    // text (e.g. the paste listeners missed it), pull the link out of it here
    // too rather than failing validation on the whole blob.
    const url = window.StashSave.extractUrlFromText(raw) || raw;

    if (!url) {
      status.textContent = 'Please enter a URL.';
      status.className = 'digest-status error';
      status.classList.remove('hidden');
      return;
    }

    try {
      new URL(url);
    } catch (e) {
      status.textContent = 'That doesn\'t look like a valid URL.';
      status.className = 'digest-status error';
      status.classList.remove('hidden');
      return;
    }

    input.value = url;
    this.addUrlRunning = true;
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';
    status.classList.add('hidden');

    const request = window.StashSave.buildScrapeRequest({
      url,
      source: 'manual',
      highlight: null,
      title: null,
    });

    try {
      const { ok, duplicate } = await window.StashSave.saveViaScrapeDetailed(
        request,
        await this.getAccessToken()
      );
      if (!ok) throw new Error('Server rejected the save');

      // Re-saving something you already have isn't an error: the existing save
      // just moves back to the top of the list.
      status.textContent = duplicate ? 'Already saved — moved to the top' : 'Saved!';
      status.className = 'digest-status success';
      status.classList.remove('hidden');

      if (this.currentView === 'all' || this.currentView === 'archived') {
        this.loadSaves();
      }

      this.addUrlRunning = false;
      setTimeout(() => this.hideAddUrlModal(), 1000);
    } catch (error) {
      console.error('Error saving URL:', error);
      this.addUrlRunning = false;
      // A rejected/absent session is a sign-in problem, not a retry-later one.
      status.textContent = error && error.noSession
        ? 'Your session expired. Sign in again, then retry.'
        : "Couldn't save this URL. Please try again.";
      status.className = 'digest-status error';
      status.classList.remove('hidden');
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save';
    }
  }

  // Share Sheet Setup Methods (iOS Shortcut save token)
  //
  // iOS/iPadOS won't let an installed PWA register into the native share
  // sheet the way it does on Android (see ios-shortcut/README.md), so the
  // supported path is an Apple Shortcut. Shortcuts can't run a Supabase
  // sign-in flow, so it authenticates with this long-lived per-user token
  // (save_tokens table) instead of a JWT — set up once here, never expires
  // on its own.
  showShareTokenModal() {
    const modal = document.getElementById('share-token-modal');
    this.openModal(modal, { onClose: () => this.hideShareTokenModal() });
    this.loadSaveToken();

    const getShortcut = document.getElementById('share-token-get-shortcut');
    const manual = modal.querySelector('.share-token-manual');
    const hasShortcutLink = !!CONFIG.IOS_SHORTCUT_URL;
    getShortcut.classList.toggle('hidden', !hasShortcutLink);
    if (hasShortcutLink) {
      document.getElementById('share-token-get-shortcut-link').href = CONFIG.IOS_SHORTCUT_URL;
    }
    // Collapsed by default when the one-tap Shortcut link is available;
    // expanded when it isn't, since building it by hand is then the only path.
    manual.open = !hasShortcutLink;
  }

  hideShareTokenModal() {
    this.closeModal(document.getElementById('share-token-modal'));
    document.getElementById('share-token-status').classList.add('hidden');
    this.cancelRegenerateSaveToken();
  }

  async loadSaveToken() {
    const field = document.getElementById('share-token-value');
    field.value = 'Loading…';
    try {
      const { data, error } = await this.supabase
        .from('save_tokens')
        .select('token')
        .eq('user_id', this.user.id)
        .single();

      if (error) throw error;
      field.value = data.token;
    } catch (error) {
      console.error('Error loading save token:', error);
      field.value = '';
      this.showShareTokenStatus("Couldn't load your save token. Try again.", 'error');
    }
  }

  async copySaveToken() {
    const token = document.getElementById('share-token-value').value;
    if (!token || token === 'Loading…') return;
    try {
      await navigator.clipboard.writeText(token);
      this.showShareTokenStatus('Token copied!', 'success');
    } catch (error) {
      console.error('Error copying save token:', error);
      this.showShareTokenStatus('Could not copy. Select and copy the token by hand.', 'error');
    }
  }

  // Swaps the modal footer for an inline confirmation instead of a native
  // confirm() — see the buttons' labels, which name the actual consequence
  // rather than a generic OK/Cancel.
  promptRegenerateSaveToken() {
    document.getElementById('share-token-footer').classList.add('hidden');
    document.getElementById('share-token-regenerate-confirm').classList.remove('hidden');
  }

  cancelRegenerateSaveToken() {
    document.getElementById('share-token-regenerate-confirm').classList.add('hidden');
    document.getElementById('share-token-footer').classList.remove('hidden');
  }

  async regenerateSaveToken() {
    document.getElementById('share-token-regenerate-confirm').classList.add('hidden');
    document.getElementById('share-token-footer').classList.remove('hidden');

    const field = document.getElementById('share-token-value');
    field.value = 'Loading…';
    try {
      const { data, error } = await this.supabase
        .from('save_tokens')
        .update({ token: crypto.randomUUID().replace(/-/g, '') })
        .eq('user_id', this.user.id)
        .select('token')
        .single();

      if (error) throw error;
      field.value = data.token;
      this.showShareTokenStatus('New token generated. Update your Shortcut with it.', 'success');
    } catch (error) {
      console.error('Error regenerating save token:', error);
      this.showShareTokenStatus("Couldn't regenerate the token. Try again.", 'error');
      this.loadSaveToken();
    }
  }

  showShareTokenStatus(message, kind) {
    const status = document.getElementById('share-token-status');
    status.textContent = message;
    status.className = `digest-status ${kind}`;
    status.classList.remove('hidden');
  }

  // Invite Friends Methods. Stash is invite-only (allowed_emails, checked by
  // a trigger at sign-up). Users can't touch that table directly; the
  // invite_friend()/my_invites() database functions add rows on their behalf
  // and cap each user at 3 invites.
  showInviteModal() {
    const modal = document.getElementById('invite-modal');
    this.openModal(modal, {
      focusEl: document.getElementById('invite-email'),
      onClose: () => this.hideInviteModal(),
    });
    this.loadInvites();
  }

  hideInviteModal() {
    this.closeModal(document.getElementById('invite-modal'));
    document.getElementById('invite-status').classList.add('hidden');
    document.getElementById('invite-email').value = '';
  }

  async loadInvites() {
    document.getElementById('invite-remaining').textContent = 'Loading…';
    try {
      const { data, error } = await this.supabase.rpc('my_invites');
      if (error) throw error;
      this.renderInvites(data);
    } catch (error) {
      console.error('Error loading invites:', error);
      document.getElementById('invite-remaining').textContent = '';
      this.showInviteStatus("Couldn't load your invites. Try again.", 'error');
    }
  }

  async sendInvite() {
    const input = document.getElementById('invite-email');
    const button = document.getElementById('invite-submit-btn');
    const email = input.value.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      this.showInviteStatus("That doesn't look like an email address.", 'error');
      input.focus();
      return;
    }

    button.disabled = true;
    try {
      const { data, error } = await this.supabase.rpc('invite_friend', { p_email: email });
      if (error) throw error;
      input.value = '';
      this.renderInvites(data);
      this.showInviteStatus(`Invite sent. Tell ${email.toLowerCase()} to sign in to Stash with that email.`, 'success');
    } catch (error) {
      console.error('Error sending invite:', error);
      // invite_friend() raises plain-English messages (already listed, out of
      // invites, bad email); anything else is a network or server fault.
      const known = error?.code && ['22023', '23505', '54000', '42501'].includes(error.code);
      this.showInviteStatus(known ? error.message : "Couldn't send the invite. Try again.", 'error');
    } finally {
      // Stays disabled when no invites are left; renderInvites set that.
      button.disabled = this._invitesRemaining === 0;
    }
  }

  renderInvites(data) {
    const remaining = data?.remaining ?? 0;
    const limit = data?.limit ?? 3;
    const invites = data?.invites || [];
    this._invitesRemaining = remaining;

    document.getElementById('invite-remaining').textContent = remaining === 0
      ? `You've used all ${limit} of your invites.`
      : `${remaining} of ${limit} invites left.`;
    document.getElementById('invite-email').disabled = remaining === 0;
    document.getElementById('invite-submit-btn').disabled = remaining === 0;

    const list = document.getElementById('invite-list');
    list.replaceChildren(...invites.map((invite) => {
      const li = document.createElement('li');
      li.className = 'invite-item';
      const email = document.createElement('span');
      email.className = 'invite-item-email';
      email.textContent = invite.email;
      const badge = document.createElement('span');
      badge.className = `invite-item-badge${invite.joined ? ' joined' : ''}`;
      badge.textContent = invite.joined ? 'Joined' : 'Invited';
      li.append(email, badge);
      return li;
    }));
    list.classList.toggle('hidden', invites.length === 0);
  }

  showInviteStatus(message, kind) {
    const status = document.getElementById('invite-status');
    status.textContent = message;
    status.className = `digest-status ${kind}`;
    status.classList.remove('hidden');
  }

  // Podcast Settings Methods (custom host personalities, #13)
  showPodcastModal() {
    const modal = document.getElementById('podcast-modal');
    this.openModal(modal, { onClose: () => this.hidePodcastModal() });
    this.loadPodcastPreferences();
  }

  hidePodcastModal() {
    const modal = document.getElementById('podcast-modal');
    this.closeModal(modal);
    document.getElementById('podcast-status').classList.add('hidden');
  }

  async loadPodcastPreferences() {
    try {
      const { data, error } = await this.supabase
        .from('user_preferences')
        .select('podcast_host_a_name, podcast_host_a_persona, podcast_host_b_name, podcast_host_b_persona, podcast_tone')
        .eq('user_id', this.user.id)
        .single();

      if (error && error.code !== 'PGRST116') { // PGRST116 = no rows
        throw error;
      }

      const prefs = data || {};
      document.getElementById('podcast-host-a-name').value = prefs.podcast_host_a_name || '';
      document.getElementById('podcast-host-a-persona').value = prefs.podcast_host_a_persona || '';
      document.getElementById('podcast-host-b-name').value = prefs.podcast_host_b_name || '';
      document.getElementById('podcast-host-b-persona').value = prefs.podcast_host_b_persona || '';
      document.getElementById('podcast-tone').value = prefs.podcast_tone || '';
    } catch (error) {
      console.error('Error loading podcast preferences:', error);
    }
  }

  async savePodcastPreferences() {
    const status = document.getElementById('podcast-status');
    const saveBtn = document.getElementById('podcast-save-btn');

    // Empty string -> null so the pipeline falls back to defaults.
    const clean = (id) => document.getElementById(id).value.trim() || null;

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';

    try {
      const { error } = await this.supabase
        .from('user_preferences')
        .upsert({
          user_id: this.user.id,
          podcast_host_a_name: clean('podcast-host-a-name'),
          podcast_host_a_persona: clean('podcast-host-a-persona'),
          podcast_host_b_name: clean('podcast-host-b-name'),
          podcast_host_b_persona: clean('podcast-host-b-persona'),
          podcast_tone: clean('podcast-tone'),
        }, {
          onConflict: 'user_id'
        });

      if (error) throw error;

      status.textContent = 'Saved! Your next podcast will use these hosts.';
      status.className = 'digest-status success';
      status.classList.remove('hidden');

      setTimeout(() => this.hidePodcastModal(), 1500);
    } catch (error) {
      console.error('Error saving podcast preferences:', error);
      status.textContent = 'Error saving preferences. Please try again.';
      status.className = 'digest-status error';
      status.classList.remove('hidden');
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save Settings';
    }
  }

  // Import Methods (CSV from Pocket/Instapaper/etc.)
  showImportModal() {
    const modal = document.getElementById('import-modal');
    this.resetImportModal();
    this.openModal(modal, { onClose: () => this.hideImportModal() });
  }

  hideImportModal() {
    // Don't let the modal be dismissed mid-import — that would orphan the
    // in-flight scrape requests with no feedback.
    if (this.importRunning) return;
    this.closeModal(document.getElementById('import-modal'));
  }

  // Reset the modal back to its initial "choose a file" state.
  resetImportModal() {
    this.importRows = null;
    this.importRunning = false;
    this.importStop = false;

    const fileInput = document.getElementById('import-file');
    fileInput.value = '';
    fileInput.disabled = false;

    document.getElementById('import-summary').classList.add('hidden');
    document.getElementById('import-progress').classList.add('hidden');
    document.getElementById('import-progress-fill').style.width = '0%';
    document.getElementById('import-status').classList.add('hidden');

    const startBtn = document.getElementById('import-start-btn');
    startBtn.disabled = true;
    startBtn.textContent = 'Import';
    document.getElementById('import-cancel-btn').textContent = 'Cancel';
  }

  async handleImportFile(file) {
    const summary = document.getElementById('import-summary');
    const status = document.getElementById('import-status');
    const startBtn = document.getElementById('import-start-btn');

    status.classList.add('hidden');
    this.importRows = null;
    startBtn.disabled = true;

    if (!file) {
      summary.classList.add('hidden');
      return;
    }

    let text;
    try {
      text = await file.text();
    } catch (e) {
      summary.classList.add('hidden');
      status.textContent = 'Could not read that file. Please try again.';
      status.className = 'digest-status error';
      status.classList.remove('hidden');
      return;
    }

    const rows = window.StashImport.parseCsv(text);

    if (rows.length === 0) {
      summary.classList.add('hidden');
      status.textContent = 'No articles with a URL column were found in that CSV.';
      status.className = 'digest-status error';
      status.classList.remove('hidden');
      return;
    }

    this.importRows = rows;
    summary.textContent = `Found ${rows.length} article${rows.length === 1 ? '' : 's'} to import.`;
    summary.classList.remove('hidden');
    startBtn.disabled = false;
  }

  // Cancel doubles as "stop" during a run and "close" otherwise.
  handleImportCancel() {
    if (this.importRunning) {
      this.importStop = true;
      document.getElementById('import-cancel-btn').textContent = 'Stopping…';
      return;
    }
    this.hideImportModal();
  }

  async runImport() {
    const rows = this.importRows || [];
    if (!rows.length || this.importRunning) return;

    const startBtn = document.getElementById('import-start-btn');
    const cancelBtn = document.getElementById('import-cancel-btn');
    const fileInput = document.getElementById('import-file');
    const progress = document.getElementById('import-progress');
    const fill = document.getElementById('import-progress-fill');
    const label = document.getElementById('import-progress-label');
    const status = document.getElementById('import-status');

    this.importRunning = true;
    this.importStop = false;

    startBtn.disabled = true;
    startBtn.textContent = 'Importing…';
    fileInput.disabled = true;
    cancelBtn.textContent = 'Stop';
    status.classList.add('hidden');
    progress.classList.remove('hidden');

    const total = rows.length;
    let done = 0;
    let failed = 0;

    const updateProgress = () => {
      const pct = Math.round((done / total) * 100);
      fill.style.width = `${pct}%`;
      label.textContent = `Imported ${done} of ${total}${failed ? ` · ${failed} failed` : ''}`;
    };
    updateProgress();

    let cursor = 0;
    const accessToken = await this.getAccessToken();
    const worker = async () => {
      while (cursor < rows.length && !this.importStop) {
        const row = rows[cursor++];
        try {
          const req = window.StashSave.buildScrapeRequest({
            url: row.url,
            source: 'import',
            created_at: row.created_at, // preserve original save date when present
          });
          const ok = await window.StashSave.saveViaScrape(req, accessToken);
          if (!ok) failed++;
        } catch (e) {
          failed++;
        }
        done++;
        updateProgress();
      }
    };

    // A little concurrency keeps large imports moving without hammering the
    // scraper Edge Function.
    const CONCURRENCY = 3;
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    this.importRunning = false;
    const imported = done - failed;
    const stopped = this.importStop && cursor < rows.length;

    let message = `Imported ${imported} article${imported === 1 ? '' : 's'}.`;
    if (failed) message += ` ${failed} could not be fetched.`;
    if (stopped) message += ' Import stopped.';

    status.textContent = message;
    status.className = `digest-status ${failed && imported === 0 ? 'error' : 'success'}`;
    status.classList.remove('hidden');

    window.StashAnalytics?.capture('import_completed', { total, imported, failed, stopped });

    startBtn.textContent = 'Import';
    cancelBtn.textContent = 'Close';

    // Refresh the list so freshly imported saves show up.
    if (imported > 0 && (this.currentView === 'all' || this.currentView === 'archived')) {
      this.loadSaves();
    }
  }
}

// Initialize app
const app = new StashApp();
// Exposed for inline handlers (e.g. thumbnail onerror fallback).
window.stashApp = app;
