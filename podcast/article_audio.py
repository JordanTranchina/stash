"""Make the audio version of one saved article.

Run by .github/workflows/article-audio.yml with SAVE_ID set. Reads the save with
the service role key, renders it with edge-tts, uploads the MP3 to the `audio`
bucket, and sets saves.audio_url, which the web app is waiting for.

The workflow logs are public, so do not print titles or article text here.
"""

import asyncio
import os
import re
import sys
import tempfile
from pathlib import Path

import edge_tts
import requests
import sentry_sdk
from dotenv import load_dotenv

load_dotenv()

SUPABASE_URL = os.getenv("SUPABASE_URL")
SUPABASE_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY")
STORAGE_BUCKET = "audio"

# The second voice is the fallback when the first one is unavailable.
VOICES = ("en-US-AriaNeural", "en-US-JennyNeural")
ATTEMPTS_PER_VOICE = 2
RETRY_DELAY_SECONDS = 5

# Same rule as updateAudioIndicator in web/app.js and request-article-audio.
MIN_CONTENT_CHARS = 100
# About 30 minutes of speech.
MAX_WORDS = 4500


def get_headers():
    return {"apikey": SUPABASE_KEY, "Authorization": f"Bearer {SUPABASE_KEY}"}


def fetch_save(save_id):
    response = requests.get(
        f"{SUPABASE_URL}/rest/v1/saves",
        headers=get_headers(),
        params={"select": "id,title,content,highlight,audio_url", "id": f"eq.{save_id}"},
        timeout=30,
    )
    response.raise_for_status()
    rows = response.json()
    return rows[0] if rows else None


def build_speech_text(save):
    """Turn an article's markdown into plain text that sounds right aloud."""
    text = save.get("content") or ""

    text = re.sub(r"```[\s\S]*?```", "", text)
    # Images go before links, or ![alt](url) is left behind as "!alt".
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"<[^>\n]+>", "", text)
    text = re.sub(r"https?://\S+", "", text)
    text = re.sub(r"^\s*([-*_]\s*){3,}$", "", text, flags=re.MULTILINE)
    text = re.sub(r"^\s*(#{1,6}|>|[-*+])\s+", "", text, flags=re.MULTILINE)
    text = re.sub(r"(\*\*|__)(.+?)\1", r"\2", text)
    text = re.sub(r"(?<!\w)([*_])(.+?)\1(?!\w)", r"\2", text)
    text = text.replace("`", "")
    text = re.sub(r"\n{3,}", "\n\n", text).strip()

    text = f"{save.get('title') or 'Article'}.\n\n{text}"
    words = text.split()
    if len(words) > MAX_WORDS:
        text = " ".join(words[:MAX_WORDS]) + "... This is the end of the audio. The article continues in Stash."
    return text


async def synthesize(text, path):
    """Render ``text`` to ``path``, with retries and a fallback voice."""
    last_error = None
    for voice in VOICES:
        for _ in range(ATTEMPTS_PER_VOICE):
            try:
                await edge_tts.Communicate(text, voice).save(str(path))
                if path.stat().st_size > 0:
                    return
                last_error = "empty audio file"
            except Exception as e:
                last_error = e
            print(f"TTS attempt with {voice} failed: {last_error}")
            await asyncio.sleep(RETRY_DELAY_SECONDS)
    raise RuntimeError(f"Every TTS attempt failed: {last_error}")


def upload_audio(path, save_id):
    filename = f"{save_id}.mp3"
    response = requests.post(
        f"{SUPABASE_URL}/storage/v1/object/{STORAGE_BUCKET}/{filename}",
        headers={**get_headers(), "Content-Type": "audio/mpeg", "x-upsert": "true"},
        data=path.read_bytes(),
        timeout=120,
    )
    response.raise_for_status()
    return f"{SUPABASE_URL}/storage/v1/object/public/{STORAGE_BUCKET}/{filename}"


def set_audio_url(save_id, audio_url):
    response = requests.patch(
        f"{SUPABASE_URL}/rest/v1/saves",
        headers={**get_headers(), "Prefer": "return=representation"},
        params={"id": f"eq.{save_id}", "select": "id"},
        json={"audio_url": audio_url},
        timeout=30,
    )
    response.raise_for_status()
    # PostgREST answers 200 with an empty list when no row matched.
    if not response.json():
        raise RuntimeError("The save was not updated with its audio URL.")


def generate_for_save(save_id):
    save = fetch_save(save_id)
    if not save:
        raise RuntimeError("No save found with this id.")
    if save.get("audio_url"):
        print("This save already has audio.")
        return
    if save.get("highlight") or len(save.get("content") or "") <= MIN_CONTENT_CHARS:
        raise RuntimeError("This save has no article text to read aloud.")

    text = build_speech_text(save)
    print(f"Generating audio for {len(text.split())} words...")
    with tempfile.TemporaryDirectory() as tmpdir:
        path = Path(tmpdir) / "article.mp3"
        asyncio.run(synthesize(text, path))
        print(f"Uploading {path.stat().st_size / 1024 / 1024:.1f} MB...")
        audio_url = upload_audio(path, save_id)
    set_audio_url(save_id, audio_url)
    print("Done.")


def main():
    # No-op when SENTRY_DSN is not set.
    sentry_sdk.init(dsn=os.getenv("SENTRY_DSN"), environment="article-audio", traces_sample_rate=0)

    save_id = os.getenv("SAVE_ID")
    if not (SUPABASE_URL and SUPABASE_KEY and save_id):
        sys.exit("SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SAVE_ID are required.")
    try:
        generate_for_save(save_id)
    except Exception as e:
        sentry_sdk.capture_exception(e)
        sentry_sdk.flush()
        sys.exit(f"Article audio failed: {e}")


if __name__ == "__main__":
    main()
