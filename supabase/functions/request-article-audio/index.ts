import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { reportError } from "../_shared/sentry.ts";

// "Listen to this article" endpoint. The reading pane POSTs { saveId } here;
// this function checks that the caller owns the save, then triggers the
// article-audio.yml GitHub Actions workflow for it. The workflow writes
// saves.audio_url, which is what the app waits for.
//
// Uses the same secrets as request-podcast: GITHUB_TOKEN (Actions: read and
// write), GITHUB_REPO, and optionally GITHUB_WORKFLOW_REF (default "main").

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, content-type, authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const WORKFLOW_FILE = "article-audio.yml";
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Same rule as updateAudioIndicator in web/app.js and podcast/article_audio.py.
const MIN_CONTENT_CHARS = 100;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Missing Authorization header" }, 401);

    // Every query runs as the caller, so RLS hides other users' saves.
    const client = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const { data: authData, error: authError } = await client.auth.getUser();
    if (authError || !authData?.user) return json({ error: "Invalid or expired token" }, 401);

    const { saveId } = await req.json().catch(() => ({}));
    if (typeof saveId !== "string" || !UUID_RE.test(saveId)) {
      return json({ error: "Missing or invalid saveId" }, 400);
    }

    const { data: save, error: saveError } = await client
      .from("saves")
      .select("id, audio_url, highlight, content")
      .eq("id", saveId)
      .maybeSingle();
    if (saveError) {
      console.error("save lookup failed:", saveError.message);
      return json({ error: "Could not load this article. Try again in a bit." }, 500);
    }
    if (!save) return json({ error: "Article not found" }, 404);
    if (save.audio_url) return json({ success: true, audio_url: save.audio_url });
    if (save.highlight || (save.content || "").length <= MIN_CONTENT_CHARS) {
      return json({ error: "This save has no article text to read aloud" }, 422);
    }

    const githubToken = Deno.env.get("GITHUB_TOKEN");
    const githubRepo = Deno.env.get("GITHUB_REPO");
    if (!githubToken || !githubRepo) {
      return json({ error: "Article audio is not configured (missing GITHUB_TOKEN / GITHUB_REPO)" }, 500);
    }

    const dispatchRes = await fetch(
      `https://api.github.com/repos/${githubRepo}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${githubToken}`,
          "Accept": "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "stash-request-article-audio",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ref: Deno.env.get("GITHUB_WORKFLOW_REF") || "main",
          inputs: { save_id: save.id },
        }),
      },
    );
    if (!dispatchRes.ok) {
      const detail = await dispatchRes.text();
      await reportError(
        new Error(`article-audio dispatch failed: ${dispatchRes.status} ${detail}`),
        "request-article-audio",
      );
      return json({ error: "Couldn't start the audio. Try again shortly." }, 502);
    }

    return json({ success: true, audio_url: null }, 202);
  } catch (err) {
    await reportError(err, "request-article-audio");
    return json({ error: (err as Error).message }, 500);
  }
});
