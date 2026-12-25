// Stash Web App Configuration
// Replace these with your Supabase project details

const CONFIG = {
  // Your Supabase project URL (from Project Settings > API)
  SUPABASE_URL: 'https://jntnmvxkirrosxjquuoy.supabase.co',

  // Your Supabase anon/public key (from Project Settings > API)
  SUPABASE_ANON_KEY: 'sb_publishable_56A0I5tN0tvybD2yJ81UKQ_Fn2ibI1s',

  // GitHub Actions workflow that generates a podcast episode. The "Generate
  // Podcast Now" button deep-links here so you can trigger a run on demand
  // (the workflow has workflow_dispatch enabled). Update the owner/repo to match
  // your fork.
  PODCAST_WORKFLOW_URL: 'https://github.com/JordanTranchina/stash/actions/workflows/podcast.yml',

  // The account this instance's owner signs in with. UI-only: it hides the
  // "Generate Podcast Now" GitHub Actions link (which a friend can't use and
  // shouldn't need to see) from everyone else. Not a security boundary —
  // that's what RLS and the Edge Functions' JWT checks are for. A user id
  // isn't a secret (it's already embedded in every JWT), so this is safe to
  // commit like the anon key above.
  OWNER_USER_ID: '6c7a3a96-16cd-4702-ac7b-0c7a4a81346d',

  // Sentry DSN for client-side error reporting. A Sentry DSN isn't a secret
  // (it's write-only, meant to be public), so it's safe to commit like the
  // Supabase anon key above. Leave blank to disable error reporting.
  SENTRY_DSN: 'https://54bdb933e682bf9d4c9a1103da24fe87@o4511824474210304.ingest.us.sentry.io/4511824499441664',

  // PostHog project API key for usage analytics (saves, sorting, search,
  // reading progress — see analytics.js). Like the Sentry DSN above, a
  // PostHog API key is write-only and safe to commit. Leave blank to disable
  // analytics. See documentation/SETUP.md for how to get one.
  POSTHOG_API_KEY: 'phc_srWbtErFLCzbZcMKmQ48mU8cf77CKG522dyPvoUnRGE3',

  // PostHog ingestion host: 'https://us.i.posthog.com' (US cloud, default)
  // or 'https://eu.i.posthog.com' (EU cloud) — match your project's region.
  POSTHOG_HOST: 'https://us.i.posthog.com',

  // Browser extension release metadata and download URLs (Settings > Capture Tools).
  // Kept here so future Chrome Web Store / Firefox Add-ons URLs can replace the
  // GitHub Release zip links without changing UI markup.
  EXTENSION_VERSION: '1.1.1',
  CHROME_EXTENSION_URL: 'https://github.com/JordanTranchina/stash/releases/download/extension-v1.1.1/stash-chrome-extension-v1.1.1.zip',
  FIREFOX_EXTENSION_URL: 'https://github.com/JordanTranchina/stash/releases/download/extension-v1.1.1/stash-firefox-extension-v1.1.1.zip',

  // iCloud link to the "Save to Stash" Apple Shortcut template (see
  // ios-shortcut/README.md). The Shortcut already has this instance's
  // SUPABASE_URL/SUPABASE_ANON_KEY baked in and asks the installer for only
  // one thing — their own save token — via a built-in Shortcuts "import
  // question". Settings > iOS Share Sheet links here when set. Leave blank
  // to fall back to the manual, build-it-yourself steps in that guide.
  IOS_SHORTCUT_URL: 'https://www.icloud.com/shortcuts/c72d992550e649c4997e50ded89449fb',
};
