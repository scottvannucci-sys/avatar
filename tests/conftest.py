"""Shared fixtures: isolated app instance per test with fake providers."""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

os.environ.setdefault("TMP", str(Path(__file__).resolve().parent.parent / ".venv" / "tmp"))
os.environ.setdefault("TEMP", str(Path(__file__).resolve().parent.parent / ".venv" / "tmp"))


@pytest.fixture()
def fresh_env(monkeypatch):
    """Baseline env: auth off, no providers configured."""
    from gateway.settings import reset_settings
    from gateway.sessions import reset_sessions
    from gateway.turns import reset_turns
    from gateway.providers.registry import reset_registry

    monkeypatch.delenv("AUTH_TOKENS", raising=False)
    monkeypatch.delenv("ALLOWED_ORIGINS", raising=False)
    monkeypatch.delenv("REQUIRE_AUTH", raising=False)
    monkeypatch.delenv("STT_URL", raising=False)
    monkeypatch.delenv("TTS_QWEN_URL", raising=False)
    monkeypatch.delenv("TTS_FISH_URL", raising=False)
    monkeypatch.delenv("LLM_BASE_URL", raising=False)
    monkeypatch.delenv("LLM_MODEL", raising=False)
    monkeypatch.delenv("RATE_LIMIT_PER_MIN", raising=False)
    monkeypatch.delenv("MAX_AUDIO_MB", raising=False)
    monkeypatch.delenv("TRANSCRIPT_RETENTION", raising=False)

    reset_settings()
    reset_sessions()
    reset_turns()
    reset_registry()
    from gateway.hub import hub
    hub._conns.clear()
    from gateway.routers.common import limiter
    limiter._buckets.clear()
    from gateway.routers.turn import _AUDIO_CACHE
    _AUDIO_CACHE.clear()
    yield monkeypatch

    reset_settings()
    reset_sessions()
    reset_turns()
    reset_registry()


@pytest.fixture()
def client(fresh_env):
    from fastapi.testclient import TestClient
    from gateway.main import create_app
    return TestClient(create_app())


# ---------------------------------------------------------------- fakes
class FakeSTT:
    name = "stt"

    def __init__(self, text="hello there", fail=None, model="fake-whisper"):
        self.text = text
        self.fail = fail            # "unavailable" | "error"
        self.model = model
        self.calls = []

    async def transcribe(self, audio, content_type, language="en", turn=None):
        self.calls.append((len(audio), content_type, language))
        if self.fail == "unavailable":
            from gateway.providers.base import ProviderUnavailable
            raise ProviderUnavailable("fake stt down")
        if self.fail == "error":
            from gateway.providers.base import ProviderError
            raise ProviderError("fake stt rejected audio")
        from gateway.providers.base import Transcript
        return Transcript(text=self.text, language=language, duration_s=1.2,
                          model=self.model)

    async def healthy(self):
        return self.fail is None


class FakeTTS:
    name = "tts"

    def __init__(self, label="fake", healthy=True):
        self.label = label
        self._healthy = healthy
        self.requests = []
        self.cancelled = []

    WAV = (b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
           b"\x80>\x00\x00\x00}\x00\x00\x01\x00\x08\x00data\x04\x00\x00\x00"
           b"\x00\x00\x00\x00")

    async def synthesize(self, text, voice="default", turn=None):
        self.requests.append((text, voice))
        return TtsResultFake(self.WAV, "audio/wav", self.label, voice)

    async def healthy(self):
        return self._healthy

    async def cancel(self, turn_id):
        self.cancelled.append(turn_id)


class TtsResultFake:
    def __init__(self, audio, ctype, provider, voice):
        self.audio = audio
        self.content_type = ctype
        self.provider = provider
        self.voice = voice
        self.duration_s = 0.1
        self.synthesis_s = 0.05
        self.cached = False


class FakeLLM:
    name = "llm"

    def __init__(self, reply="a real reply", chunks=None, delay_chunks=0):
        self.reply = reply
        self.chunks = chunks or ([reply] if reply else [])
        self.delay_chunks = delay_chunks
        self.stream_calls = []

    def stream(self, messages, turn):
        self.stream_calls.append(list(messages))
        return self._gen(turn)

    async def _gen(self, turn):
        from gateway.providers.base import LlmChunk
        for c in self.chunks:
            if turn is not None and turn.is_cancelled:
                return
            if self.delay_chunks:
                import asyncio
                await asyncio.sleep(self.delay_chunks)
            yield LlmChunk(text=c)
        yield LlmChunk(text="", done=True)

    async def complete(self, messages, turn):
        return self.reply

    async def healthy(self):
        return True


def install_fakes(stt=None, tts_chain=None, llm=None):
    """Replace registry internals with fakes."""
    from gateway.providers import registry as regmod

    reg = regmod.get_registry()
    reg._stt = stt
    reg._tts_chain = tts_chain or []
    reg._llm = llm
    reg._health.clear()
    return reg


def session_envelopes(client, device_id="fire-hd10-office"):
    from gateway.sessions import get_sessions
    sid = get_sessions().session_id_for_device(device_id)
    if sid is None:
        return []
    return list(get_sessions().get_session(sid).replay)
