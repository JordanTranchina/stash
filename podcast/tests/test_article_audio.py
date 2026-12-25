import asyncio
import os
import sys
from unittest.mock import MagicMock

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import article_audio

SAVE_ID = "11111111-1111-1111-1111-111111111111"


def make_save(**overrides):
    return {"id": SAVE_ID, "title": "A title", "content": "Some words. " * 30,
            "highlight": None, "audio_url": None, **overrides}


@pytest.fixture
def pipeline(monkeypatch):
    """Stub the network steps and record what the run did."""
    calls = {"spoken": [], "audio_url": None}

    async def synthesize(text, path):
        calls["spoken"].append(text)
        path.write_bytes(b"mp3")

    monkeypatch.setattr(article_audio, "synthesize", synthesize)
    monkeypatch.setattr(article_audio, "upload_audio", lambda path, save_id: f"https://x/{save_id}.mp3")
    monkeypatch.setattr(article_audio, "set_audio_url", lambda save_id, url: calls.update(audio_url=url))
    return calls


def test_markdown_is_not_read_aloud():
    text = article_audio.build_speech_text(make_save(content=(
        "## Heading\n\n![chart](https://x.com/a.png)\n\n"
        "This is **bold**, *soft* and a [link](https://x.com).\n\n"
        "- item with `snake_case_name`\n\n---\n\n```js\nsecret()\n```\n\nSee https://x.com/y"
    )))
    assert text.startswith("A title.\n\nHeading")
    assert "This is bold, soft and a link." in text
    assert "item with snake_case_name" in text
    for leftover in ("http", "chart", "secret", "*", "#", "`", "---"):
        assert leftover not in text


def test_long_article_is_cut_and_says_so():
    text = article_audio.build_speech_text(make_save(content="word " * 10000))
    assert len(text.split()) < article_audio.MAX_WORDS + 20
    assert text.endswith("The article continues in Stash.")


def test_generates_and_records_audio(monkeypatch, pipeline):
    monkeypatch.setattr(article_audio, "fetch_save", lambda _: make_save())
    article_audio.generate_for_save(SAVE_ID)
    assert len(pipeline["spoken"]) == 1
    assert pipeline["audio_url"] == f"https://x/{SAVE_ID}.mp3"


def test_existing_audio_is_not_made_again(monkeypatch, pipeline):
    monkeypatch.setattr(article_audio, "fetch_save", lambda _: make_save(audio_url="https://x/a.mp3"))
    article_audio.generate_for_save(SAVE_ID)
    assert pipeline["spoken"] == []


@pytest.mark.parametrize("save", [None, make_save(content="short"), make_save(highlight="quote")])
def test_unreadable_save_fails_the_run(monkeypatch, pipeline, save):
    monkeypatch.setattr(article_audio, "fetch_save", lambda _: save)
    with pytest.raises(RuntimeError):
        article_audio.generate_for_save(SAVE_ID)
    assert pipeline["audio_url"] is None


def test_update_that_matches_no_row_fails(monkeypatch):
    """The old generator failed silently because an empty answer looked fine."""
    monkeypatch.setattr(article_audio.requests, "patch",
                        lambda *a, **k: MagicMock(json=lambda: []))
    with pytest.raises(RuntimeError):
        article_audio.set_audio_url(SAVE_ID, "https://x/a.mp3")


def test_falls_back_to_the_second_voice(monkeypatch, tmp_path):
    used = []

    class Communicate:
        def __init__(self, text, voice):
            self.voice = voice

        async def save(self, path):
            used.append(self.voice)
            with open(path, "wb") as f:
                f.write(b"" if self.voice == article_audio.VOICES[0] else b"mp3")

    monkeypatch.setattr(article_audio.edge_tts, "Communicate", Communicate)
    monkeypatch.setattr(article_audio, "RETRY_DELAY_SECONDS", 0)
    asyncio.run(article_audio.synthesize("hello", tmp_path / "a.mp3"))
    assert used == [article_audio.VOICES[0]] * 2 + [article_audio.VOICES[1]]
