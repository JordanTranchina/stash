import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
// `?external=canvas` keeps esm.sh/the edge bundler from trying to build
// linkedom's optional native `canvas` dependency (a .node binary that fails to
// bundle). deno.json maps `canvas` to canvas_stub.js, which must stay inert:
// linkedom builds a canvas for every <canvas> tag it parses.
import { parseHTML } from "https://esm.sh/linkedom@0.16.8?external=canvas";
import { Readability } from "https://esm.sh/@mozilla/readability@0.5.0";
import { reportError } from "../_shared/sentry.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, content-type, authorization, x-stash-save-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Lightweight columns returned to callers on save/dedup responses. Avoids
// detoasting, serializing, and transferring `content` (up to 100 KB) and `fts`.
const SAVE_RESPONSE_COLUMNS = "id, url, title, site_name, created_at";

// Hosts that wrap the real article behind a redirect/interstitial page (share
// sheets, link shorteners). When we land on one of these we try to discover the
// canonical destination and re-fetch it so Readability sees the real article.
const REDIRECT_WRAPPER_HOSTS = [
  "share.google",
  "www.google.com",
  "news.google.com",
  "l.facebook.com",
  "t.co",
  "lnkd.in",
  "trib.al",
];

// Turn the caller's `url` field into a fetchable http(s) URL, or null when it
// holds no link at all. Share sheets rarely send a bare link: the text can be
// "Title https://…", and an iOS Shortcut whose body still holds the placeholder
// text instead of the URLs variable sends the literal word "URLs" (issue #167).
// Without this check such input reached new URL()/fetch() and failed as a 500
// "Invalid URL" in Sentry instead of a 400 the caller can act on. Mirrors the
// scheme and bare-host rules of StashSave.extractUrlFromText in web/save-lib.js.
const BARE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}(?::\d{2,5})?(?:[\/?#]\S*)?$/i;

function normalizeSaveUrl(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const raw = input.trim();
  if (!raw) return null;

  const trimPunctuation = (u: string) => u.replace(/[)\]}>.,;:!?'"]+$/, "");
  const scheme = raw.match(/https?:\/\/[^\s]+/i);
  let candidate = "";
  if (scheme) candidate = trimPunctuation(scheme[0]);
  else if (BARE_HOST_RE.test(trimPunctuation(raw))) candidate = "https://" + trimPunctuation(raw);
  if (!candidate) return null;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    // Keep the caller's spelling (not parsed.href) so duplicate checks still
    // match saves stored before this helper existed.
    return candidate;
  } catch {
    return null;
  }
}

// X (Twitter) hosts. X refuses to serve article content to a logged-out
// server-side reader: what comes back is a login wall, and because that wall is
// the densest run of text in an otherwise <p>-free React shell, Readability
// scores it as the article. Left alone, an x.com save lands with "Log in or
// sign up for X / Relevant people" as its body. See fetchXPost() for the fix.
const X_HOSTS = ["x.com", "twitter.com"];

function isXHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^(www|mobile|m)\./, "");
    return X_HOSTS.includes(host);
  } catch {
    return false;
  }
}

// The numeric post id from /<handle>/status/<id>.
function xStatusId(url: string): string | null {
  try {
    const match = new URL(url).pathname.match(/\/status(?:es)?\/(\d+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

// Pull a post's real text from X's public embed endpoint — the same one that
// backs embedded posts on other sites, so it needs no auth and exposes nothing
// that isn't already public. It is X's internal endpoint rather than a
// documented API, so every failure here is soft: we fall back to the page's
// own metadata instead of failing the save.
async function fetchXPost(url: string): Promise<Record<string, unknown> | null> {
  const id = xStatusId(url);
  if (!id) return null;

  try {
    const endpoint = `https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${id}`;
    const response = await fetch(endpoint, { headers: { "User-Agent": BROWSER_UA } });
    if (!response.ok) return null;

    // A missing/withheld post answers with an HTML error page, not JSON.
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("json")) return null;

    return xPostToArticle(await response.json());
  } catch (e) {
    console.error("X embed lookup failed:", e);
    return null;
  }
}

// Shape an embed-endpoint payload into the article record the rest of the
// function works with. Returns null for anything without usable text so the
// caller can fall back to metadata rather than saving an empty body.
function xPostToArticle(post: any): Record<string, unknown> | null {
  // Long-form posts carry their full body under note_tweet; `text` is the
  // truncated preview for those.
  const noteText = post?.note_tweet?.note_tweet_results?.result?.text;
  const text = String(noteText || post?.text || "").trim();
  if (!text) return null;

  const images: string[] = [
    ...(Array.isArray(post?.photos) ? post.photos.map((p: any) => p?.url) : []),
    ...(Array.isArray(post?.mediaDetails) ? post.mediaDetails.map((m: any) => m?.media_url_https) : []),
  ].filter((src: unknown): src is string => typeof src === "string" && src.length > 0);

  const uniqueImages = [...new Set(images)];
  const firstLine = text.split("\n").map((l: string) => l.trim()).find(Boolean) || "";
  const handle = post?.user?.screen_name ? `@${post.user.screen_name}` : null;

  return {
    title: firstLine.slice(0, 100) || "Untitled",
    excerpt: text.replace(/\s+/g, " ").slice(0, 300),
    content: [text, ...uniqueImages.map((src) => `![](${src})`)].join("\n\n"),
    image_url: uniqueImages[0] || post?.user?.profile_image_url_https || null,
    site_name: "X",
    author: post?.user?.name || handle,
    published_at: post?.created_at || null,
  };
}

// Extract meta content by name or property
function extractMeta(doc: any, attr: string, value: string): string | null {
  const el = doc.querySelector(`meta[${attr}="${value}"]`);
  return el?.getAttribute("content") || null;
}

// Best-effort human title derived from a URL slug. Used only as a last resort
// when we couldn't scrape a real title (e.g. a bot-blocked or paywalled page
// saved as a bare link) so the save still reads as something meaningful in the
// list instead of "Untitled".
function titleFromUrl(u: string): string {
  try {
    const slug = new URL(u).pathname.split("/").filter(Boolean).pop() || "";
    const cleaned = slug
      .replace(/\.(html?|php|aspx?)$/i, "")   // drop a file extension
      .replace(/-[0-9a-f]{6,}$/i, "")          // drop a trailing hash/id (e.g. Medium's)
      .replace(/[-_]+/g, " ")
      .trim();
    if (!cleaned) return "";
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  } catch {
    return "";
  }
}

// Pull the most likely "real" destination URL out of an interstitial/redirect
// page: a meta-refresh, canonical link, og:url, or a prominent anchor.
function findRedirectTarget(html: string, currentUrl: string): string | null {
  const { document } = parseHTML(html);

  // <meta http-equiv="refresh" content="0; url=https://...">
  const refresh = document.querySelector('meta[http-equiv="refresh"], meta[http-equiv="Refresh"]');
  const refreshContent = refresh?.getAttribute("content");
  if (refreshContent) {
    const match = refreshContent.match(/url=([^;]+)/i);
    if (match) {
      try { return new URL(match[1].trim().replace(/['"]/g, ""), currentUrl).href; } catch { /* ignore */ }
    }
  }

  const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href");
  const ogUrl = extractMeta(document, "property", "og:url");
  const candidate = canonical || ogUrl;
  if (candidate) {
    try {
      const resolved = new URL(candidate, currentUrl);
      // Only treat it as a redirect if it points somewhere other than the wrapper.
      if (resolved.hostname !== new URL(currentUrl).hostname) return resolved.href;
    } catch { /* ignore */ }
  }

  return null;
}

// Class/id/data-track fragments that mark recirculation, promo and chrome
// blocks (related-article teasers, "popular stories", newsletter/subscribe
// prompts, share bars, comments). These modules routinely contain text
// truncated with "…" that Readability otherwise swallows into the article body.
const NOISE_RE = /(?:^|[\s_-])(related|popular|recirc|read-?more|more-?stories|newsletter|subscribe|promo|social|share-?(?:bar|button|tool)|comment|disqus|trending|recommend|outbrain|taboola|linkback|sidebar)(?:[\s_-]|$)/i;

// Themes also put these words on layout wrappers: WordPress's Genesis marks
// <body> itself "content-sidebar", and removing that left an empty article.
// The page's own headline tells such a wrapper apart from a real sidebar.
function wrapsArticle(el: any): boolean {
  return /^(?:html|body)$/i.test(el.tagName) || !!el.querySelector("h1");
}

// Strip obvious non-article nodes from the DOM before Readability scores it, so
// sidebars and "you might also like" teaser cards don't get merged into the
// content. Conservative on purpose: only clear chrome tags and elements whose
// id/class/data-track advertise themselves as recirculation/promo.
function removeNoise(document: any) {
  document
    .querySelectorAll("script,style,noscript,iframe,svg,form,nav,aside,footer")
    .forEach((el: any) => el.remove());

  document.querySelectorAll("[class],[id],[data-track]").forEach((el: any) => {
    const signature = `${el.getAttribute("class") || ""} ${el.getAttribute("id") || ""} ${el.getAttribute("data-track") || ""}`;
    if (NOISE_RE.test(signature) && !wrapsArticle(el)) el.remove();
  });
}

// Resolve an image/link URL to an absolute one, skipping empty / inline data
// URIs. Relative paths are resolved against the article URL so they still load.
function resolveUrl(src: string | null, baseUrl: string): string | null {
  if (!src) return null;
  const trimmed = src.trim();
  if (!trimmed || trimmed.startsWith("data:")) return null;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return null;
  }
}

// Serialize Readability's article HTML to Markdown, keeping images inline where
// they appear in the article (Pocket-style) rather than dropping them. The
// reading view renders this Markdown with `marked`, so `![alt](src)` becomes an
// inline <img>. Text is whitespace-normalized the same way the old paragraph
// extractor was, so recirculation teaser cards don't run words together.
function htmlToMarkdown(root: any, baseUrl: string): string {
  function walk(node: any): string {
    let out = "";
    node.childNodes.forEach((child: any) => {
      // 3 = TEXT_NODE, 1 = ELEMENT_NODE
      if (child.nodeType === 3) {
        out += (child.textContent || "").replace(/\s+/g, " ");
      } else if (child.nodeType === 1) {
        const tag = (child.tagName || "").toLowerCase();
        if (tag === "img") {
          const src = child.getAttribute("src") ||
                      child.getAttribute("data-src") ||
                      child.getAttribute("data-original") ||
                      child.getAttribute("data-lazy-src");
          const abs = resolveUrl(src, baseUrl);
          if (abs) {
            const alt = (child.getAttribute("alt") || "").replace(/\s+/g, " ").trim();
            out += `\n\n![${alt}](${abs})\n\n`;
          }
        } else if (["p", "div", "section", "article", "header", "figure"].includes(tag)) {
          out += "\n\n" + walk(child) + "\n\n";
        } else if (["h1", "h2", "h3", "h4", "h5", "h6"].includes(tag)) {
          out += "\n\n" + "#".repeat(Number(tag[1])) + " " + walk(child).trim() + "\n\n";
        } else if (tag === "br") {
          out += "\n";
        } else if (tag === "li") {
          out += "\n- " + walk(child).trim();
        } else if (["ul", "ol"].includes(tag)) {
          out += "\n" + walk(child) + "\n";
        } else if (tag === "blockquote") {
          const inner = walk(child).trim().split("\n").map((l) => "> " + l).join("\n");
          out += "\n\n" + inner + "\n\n";
        } else if (tag === "figcaption") {
          const caption = walk(child).trim();
          if (caption) out += "\n\n*" + caption + "*\n\n";
        } else if (tag === "a") {
          const href = child.getAttribute("href");
          const text = walk(child).trim();
          const abs = resolveUrl(href, baseUrl);
          if (abs && text && !href.startsWith("#")) out += `[${text}](${abs})`;
          else out += text;
        } else if (["strong", "b"].includes(tag)) {
          out += "**" + walk(child) + "**";
        } else if (["em", "i"].includes(tag)) {
          out += "*" + walk(child) + "*";
        } else if (tag === "code") {
          out += "`" + walk(child) + "`";
        } else if (tag === "pre") {
          out += "\n\n```\n" + walk(child) + "\n```\n\n";
        } else if (["script", "style", "noscript", "iframe"].includes(tag)) {
          // skip
        } else {
          out += walk(child);
        }
      }
    });
    return out;
  }

  return walk(root)
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Parse HTML and extract article data
function extractArticle(html: string, url: string) {
  const { document } = parseHTML(html);
  removeNoise(document);
  const reader = new Readability(document);
  const article = reader.parse();

  const title = article?.title ||
               extractMeta(document, "property", "og:title") ||
               document.querySelector("title")?.textContent ||
               "Untitled";

  const excerpt = article?.excerpt ||
                 extractMeta(document, "name", "description") ||
                 extractMeta(document, "property", "og:description") ||
                 "";

  const image_url = extractMeta(document, "property", "og:image");

  const site_name = extractMeta(document, "property", "og:site_name") ||
                   new URL(url).hostname.replace("www.", "");

  const author = article?.byline ||
                extractMeta(document, "name", "author") ||
                extractMeta(document, "property", "article:author") ||
                null;

  // Readability's own metadata pass already checks JSON-LD `datePublished`
  // and the `article:published_time` meta tag; a `<time datetime>` element
  // covers the rest (matches the extraction the browser extension does).
  const published_at = article?.publishedTime ||
                       document.querySelector("time[datetime]")?.getAttribute("datetime") ||
                       null;

  // Serialize the article body to Markdown, keeping images inline where they
  // appear (Pocket-style) instead of dropping them. Relative image/link URLs
  // are resolved against the article URL so they still load in the reading view.
  let content = "";
  if (article?.content) {
    const { document: articleDoc } = parseHTML(article.content);
    // Readability returns a `<div id="readability-page-1">…</div>` fragment, so
    // the content sits under documentElement (linkedom leaves an empty <body>
    // for a bare fragment). documentElement always holds the parsed nodes.
    content = htmlToMarkdown(articleDoc.documentElement || articleDoc.body || articleDoc, url);
  }

  if (!content && article?.textContent) {
    content = article.textContent;
  }

  return { title, excerpt, image_url, site_name, author, content, published_at };
}

// Fetch a URL as a browser would, transparently following redirect-wrapper
// pages (share.google, t.co, etc.) up to a couple of hops. Returns the final
// HTML and the resolved URL it came from.
async function fetchArticleHtml(inputUrl: string): Promise<{ html: string; finalUrl: string }> {
  let currentUrl = inputUrl;

  for (let hop = 0; hop < 3; hop++) {
    const response = await fetch(currentUrl, {
      headers: {
        "User-Agent": BROWSER_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      redirect: "follow",
    });

    // response.url reflects any HTTP-level redirects that were followed.
    const resolvedUrl = response.url || currentUrl;
    let html = response.ok ? await response.text() : "";
    // Some bot walls answer 200 with a challenge page; treat that the same as
    // a refused fetch so the challenge text never becomes the article body.
    if (isBotWall(html)) html = "";
    if (!html) return { html, finalUrl: resolvedUrl };

    // If we landed on a known wrapper host (or the HTML looks like an
    // interstitial), try to discover the real destination and follow it.
    const host = new URL(resolvedUrl).hostname.replace(/^www\./, "");
    const isWrapper = REDIRECT_WRAPPER_HOSTS.some((h) => host === h || host.endsWith("." + h));
    if (isWrapper) {
      const target = findRedirectTarget(html, resolvedUrl);
      if (target && target !== resolvedUrl) {
        currentUrl = target;
        continue;
      }
    }

    return { html, finalUrl: resolvedUrl };
  }

  // Ran out of hops; do one last plain fetch of wherever we ended up.
  const response = await fetch(currentUrl, { headers: { "User-Agent": BROWSER_UA }, redirect: "follow" });
  const html = response.ok ? await response.text() : "";
  return { html: isBotWall(html) ? "" : html, finalUrl: response.url || currentUrl };
}

// Markers of a bot-protection challenge page (Cloudflare "Just a moment..." /
// "Attention Required!", and the script that runs the challenge). Sites such
// as Axios and OpenAI serve one of these to many server-side fetches.
//
// Match only the challenge's own `orchestrate` script, not every
// /cdn-cgi/challenge-platform/ path: Cloudflare also adds a passive
// `/scripts/jsd/main.js` beacon from that folder to ordinary pages, and
// matching it threw away the full text of real articles (issue #134).
const BOT_WALL_RE = /<title>\s*(?:Just a moment\.\.\.|Attention Required! \| Cloudflare)\s*<\/title>|\/cdn-cgi\/challenge-platform\/[^"'\s]*orchestrate\/|window\._cf_chl_opt/i;

function isBotWall(html: string): boolean {
  return !!html && BOT_WALL_RE.test(html);
}

// The Wayback Machine URL for an archived capture, rewritten to the `id_` form
// so the page comes back exactly as archived, without the Wayback toolbar or
// rewritten links. Returns null when there is no usable capture.
function waybackRawUrl(snapshotUrl: string | null | undefined): string | null {
  if (!snapshotUrl) return null;
  const match = String(snapshotUrl).match(/^https?:\/\/web\.archive\.org\/web\/(\d+)\/(.+)$/);
  return match ? `https://web.archive.org/web/${match[1]}id_/${match[2]}` : null;
}

// Query parameters that share sheets and campaigns add to a link. The Internet
// Archive looks captures up by exact URL, so a link that still carries them
// (Google Discover adds `?shem=…`) finds nothing even when the clean article
// URL has been archived.
const TRACKING_PARAM_RE = /^(?:utm_.*|shem|fbclid|gclid|mc_cid|mc_eid|ref_?|ref_src|igshid)$/i;

function stripTrackingParams(url: string): string {
  try {
    const parsed = new URL(url);
    const tracking = [...parsed.searchParams.keys()].filter((k) => TRACKING_PARAM_RE.test(k));
    if (!tracking.length) return url;
    tracking.forEach((k) => parsed.searchParams.delete(k));
    return parsed.href;
  } catch {
    return url;
  }
}

// When the origin blocks us (bot wall, 403, paywall), read the Internet
// Archive's newest capture of the same page so the save still gets its text.
// This needs no key, but only works once the page has been archived.
// Every failure is soft: the caller falls back to a link-only save.
async function fetchBlockedArticleHtml(url: string): Promise<string> {
  try {
    const lookup = await fetch(
      `https://archive.org/wayback/available?url=${encodeURIComponent(stripTrackingParams(url))}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (!lookup.ok) return "";
    const closest = (await lookup.json())?.archived_snapshots?.closest;
    const rawUrl = closest?.available ? waybackRawUrl(closest.url) : null;
    if (!rawUrl) return "";

    const response = await fetch(rawUrl, {
      headers: { "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(15000),
    });
    const html = response.ok ? await response.text() : "";
    return isBotWall(html) ? "" : html;
  } catch (e) {
    console.error("Wayback fallback failed:", e);
    return "";
  }
}

function parseValidIsoDate(input: unknown): string | null {
  if (!input) return null;
  const d = new Date(input as string | number | Date);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

// Atomically bump an already-scraped non-highlight save before spending any
// upstream fetches or DOM parses. Returns the projected save row on a hit, or
// null when the URL is new, link-only (empty content), or the RPC errors.
async function tryBumpExistingSave(
  supabase: any,
  userId: string,
  url: string,
  createdAtIso: string | null,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await supabase
    .rpc("stash_bump_existing_save", {
      p_user_id: userId,
      p_url: url,
      p_created_at: createdAtIso,
    })
    .select(SAVE_RESPONSE_COLUMNS);
  if (error) {
    console.error("Pre-scrape duplicate check failed:", error);
    return null;
  }
  const existingSave = Array.isArray(data) ? data[0] : data;
  return existingSave || null;
}

// Scrape a non-prefetched URL. For public X status URLs, query the syndication
// embed endpoint directly first so we avoid fetching and parsing X's login-wall
// HTML. Falls back to fetchArticleHtml + extractArticle when the embed lookup
// returns null (withheld/protected posts) or for non-status/non-X URLs.
async function scrapeNonPrefetchedArticle(
  url: string,
  deps: any = {
    fetchXPost,
    fetchArticleHtml,
    fetchBlockedArticleHtml,
    extractArticle,
  },
): Promise<{ article: any; resolvedUrl: string }> {
  if (isXHost(url) && xStatusId(url)) {
    const post = await deps.fetchXPost(url);
    if (post) {
      return { article: post, resolvedUrl: url };
    }

    const { html, finalUrl } = await deps.fetchArticleHtml(url);
    const article = html ? deps.extractArticle(html, finalUrl) : null;
    if (article) {
      article.content = "";
      article.site_name = "X";
    }
    return { article, resolvedUrl: finalUrl };
  }

  // Server-side fetch, following share-link/redirect wrappers to the real
  // article so we scrape the full content the way Pocket does. Some sites
  // (Medium and other bot-blocked or paywalled pages) refuse the fetch —
  // that's handled by the graceful fallback below, not by failing the save.
  let { html, finalUrl } = await deps.fetchArticleHtml(url);
  // Bot-blocked sites (Axios, OpenAI, …) refuse every server-side fetch.
  // X is left out: its fallback is the embed endpoint below.
  if (!html && !isXHost(finalUrl)) {
    html = await deps.fetchBlockedArticleHtml(finalUrl);
  }
  let article = html ? deps.extractArticle(html, finalUrl) : null;

  // On X (e.g. a t.co redirect to a status, or an X Article URL without a
  // status id), whatever Readability found is the login wall, not the post, so
  // never keep it as the body. Swap in the real text from X's embed endpoint
  // when we can get it; otherwise keep only the page metadata so the save is
  // an honest link rather than a wall of X's own chrome.
  if (isXHost(finalUrl)) {
    const post = await deps.fetchXPost(finalUrl);
    if (post) {
      article = { ...(article || {}), ...post };
    } else if (article) {
      article.content = "";
      article.site_name = "X";
    }
  }

  return { article, resolvedUrl: finalUrl };
}

serve(async (req) => {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    // The saving user is whoever the caller authenticates as. A user_id in
    // the body is ignored: the anon key is public (it ships in the
    // extension), so trusting the body would let anyone insert articles into
    // anyone else's library.
    //
    // The service-role client is created once up front (rather than only
    // just before the insert, as before) because it now also backs the
    // save-token lookup below.
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    let userId: string;

    // The iOS Shortcut (ios-shortcut/README.md) can't run a Supabase sign-in
    // flow and a JWT expires hourly, so it authenticates instead with a
    // long-lived per-user token (supabase/migrations/20260905_save_tokens.sql)
    // that's set up once from Settings > Share Sheet Setup and never expires
    // on its own. Checked before Authorization so a Shortcut never needs to
    // also carry a JWT it has no way to obtain.
    const saveToken = req.headers.get("X-Stash-Save-Token");
    if (saveToken) {
      const { data: tokenRow } = await supabase
        .from("save_tokens")
        .update({ last_used_at: new Date().toISOString() })
        .eq("token", saveToken)
        .select("user_id")
        .maybeSingle();
      if (!tokenRow) {
        return new Response(
          JSON.stringify({ error: "Invalid save token" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      userId = tokenRow.user_id;
    } else {
      const authHeader = req.headers.get("Authorization");
      if (!authHeader) {
        return new Response(
          JSON.stringify({ error: "Missing Authorization header" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Use the caller's own apikey (every client sends its public, RLS-bound
      // publishable/anon key) for the auth lookup, falling back to the
      // injected env key. This keeps working if the project disables the
      // legacy anon JWT after migrating to sb_publishable_/sb_secret_ keys —
      // otherwise the injected SUPABASE_ANON_KEY would be an invalid apikey
      // and every save would 401. User identity still comes from getUser()
      // verifying the JWT.
      const callerApiKey = req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY")!;
      const authClient = createClient(
        Deno.env.get("SUPABASE_URL")!,
        callerApiKey,
        { global: { headers: { Authorization: authHeader } } }
      );

      const { data: authData, error: authError } = await authClient.auth.getUser();
      if (authError || !authData?.user) {
        return new Response(
          JSON.stringify({ error: "Invalid or expired token" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      userId = authData.user.id;
    }

    const { url: rawUrl, highlight, source, prefetched, created_at, title } = await req.json();

    if (!rawUrl) {
      return new Response(
        JSON.stringify({ error: "url required" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const url = normalizeSaveUrl(rawUrl);
    if (!url) {
      return new Response(
        JSON.stringify({
          error: `Not a valid link: "${String(rawUrl).slice(0, 100)}". Send an http(s) URL in the url field.`,
        }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const createdAtIso = parseValidIsoDate(created_at);

    // Pre-scrape duplicate short-circuit: when the caller didn't send
    // prefetched content and this isn't a highlight save, check if an already-
    // scraped row exists for this URL and bump it atomically before making any
    // upstream fetches. Link-only saves (empty content) return no row so they
    // fall through to scraping and backfill via stash_dedup_save().
    if (!prefetched && !highlight) {
      const existingSave = await tryBumpExistingSave(supabase, userId, url, createdAtIso);
      if (existingSave) {
        return new Response(
          JSON.stringify({ success: true, duplicate: true, save: existingSave }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    let article: any = null;
    let resolvedUrl = url;

    // If client sent prefetched data, use it (handles paywalled sites, etc.)
    if (prefetched) {
      console.log("Using prefetched data from client");
      article = {
        title: prefetched.title || "Untitled",
        excerpt: prefetched.excerpt || "",
        content: prefetched.content || "",
        image_url: prefetched.image_url || null,
        site_name: prefetched.site_name || new URL(url).hostname.replace("www.", ""),
        author: prefetched.author || null,
        published_at: prefetched.published_at || null,
      };
    } else {
      const scraped = await scrapeNonPrefetchedArticle(url);
      article = scraped.article;
      resolvedUrl = scraped.resolvedUrl;
    }

    // If the page couldn't be fetched/scraped (bot-blocked, paywalled, origin
    // down), don't drop the save. Degrade gracefully to a link-only save so the
    // article still lands in the library and can be opened or re-scraped later.
    // Losing it entirely — the old behaviour, which surfaced as a misleading
    // "saved to pending queue" on mobile and never appeared — is worse than
    // saving it without the full body.
    if (!article) {
      article = {
        title: null,
        excerpt: "",
        content: "",
        image_url: null,
        site_name: new URL(resolvedUrl).hostname.replace(/^www\./, ""),
        author: null,
        published_at: null,
      };
    }

    // Prefer the scraped title; fall back to a caller-supplied title (share
    // sheet / manual form) and finally the URL slug so a link-only save still
    // reads meaningfully instead of "Untitled".
    const scrapedTitle = article.title && article.title !== "Untitled" ? article.title : "";
    const resolvedTitle =
      scrapedTitle ||
      (title ? String(title).trim() : "") ||
      titleFromUrl(resolvedUrl) ||
      "Untitled";

    // Always store the scraped article body. A highlight/note is stored
    // alongside it (not instead of it) so a saved article is fully readable —
    // matching Pocket's behaviour rather than just keeping the shared snippet.
    const content = article.content
      ? String(article.content).substring(0, 100000)
      : null;

    // Build save object. Persist the resolved URL so share.google-style links
    // land on the real article.
    const saveData: Record<string, unknown> = {
      user_id: userId,
      url: resolvedUrl,
      title: resolvedTitle,
      excerpt: article.excerpt,
      content,
      highlight: highlight || null,
      image_url: article.image_url,
      site_name: article.site_name,
      author: article.author,
      source: source || "api",
    };

    // Preserve an explicit save date when the caller supplies one (CSV import
    // passes the original time_added so imported articles keep their order).
    // Ignore anything that isn't a valid date so we fall back to the column
    // default (now()).
    if (createdAtIso) {
      saveData.created_at = createdAtIso;
    }

    // The article's own publish date, when the source page exposed one.
    // Ignore anything that isn't a valid date so a malformed meta tag just
    // leaves the save without one instead of failing the insert.
    if (article.published_at) {
      const p = new Date(article.published_at);
      if (!isNaN(p.getTime())) {
        saveData.published_at = p.toISOString();
      }
    }

    // Save to database. Still the service-role client created above — the row
    // is written with the userId resolved above, so bypassing RLS here
    // doesn't widen access.
    //
    // `maybeSingle` rather than `single`: a duplicate save legitimately returns
    // no row. The database's dedup trigger (supabase/migrations/
    // 20260824010000_saves_url_dedup.sql) recognises a URL that's already stashed and
    // bumps that save's date instead of inserting a second copy, so PostgREST
    // has nothing to hand back.
    const { data, error } = await supabase
      .from("saves")
      .insert(saveData)
      .select(SAVE_RESPONSE_COLUMNS)
      .maybeSingle();

    if (error) {
      throw error;
    }

    if (!data) {
      // Look up the save this one collapsed into so the caller can link to it.
      const { data: existing } = await supabase
        .rpc("stash_find_save_by_url", {
          p_user_id: userId,
          p_url: resolvedUrl,
        })
        .select(SAVE_RESPONSE_COLUMNS);
      const existingSave = Array.isArray(existing) ? existing[0] : existing;

      return new Response(
        JSON.stringify({ success: true, duplicate: true, save: existingSave ?? null }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ success: true, duplicate: false, save: data }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );

  } catch (err) {
    await reportError(err, "save-page");
    return new Response(
      JSON.stringify({ error: err.message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
