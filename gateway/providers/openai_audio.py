"""OpenAI-compatible audio provider clients.

Many local serving stacks (Speaches/faster-whisper-server, vLLM-based
TTS frontends, whisper.cpp server, etc.) expose the OpenAI audio contract:

    POST {base}/audio/transcriptions   multipart: file, model?, language?
        -> {"text": "..."} (verbose_json also accepted)
    POST {base}/audio/speech           json: {model, input, voice, response_format}
        -> raw audio bytes (audio/wav | audio/mpeg | ...)
    GET  {base}/models (or /v1/models depending on base path)

The base URL is CONFIG: point STT_URL/TTS_QWEN_URL at the root that makes
these paths correct (e.g. http://host:8006/v1 when routes are /v1/audio/...).
"""
from __future__ import annotations

import time
from typing import Optional

import httpx

from .base import (STTProvider, TTSProvider, TtsResult, Transcript,
                   ProviderError, ProviderUnavailable)
from ..turns import Turn


async def _any_health_ok(c, base_url: str) -> bool:
    """Accept /models, /health, or /ready at the SERVER ROOT. OpenAI-style
    servers keep routes under /v1 but expose health at the root, so a
    trailing '/v1' is stripped for health probes only."""
    root = base_url.rstrip("/")
    if root.endswith("/v1"):
        root = root[:-3]
    for path in ("/models", "/health", "/ready"):
        try:
            r = await c.get(root + path)
            if r.status_code != 200:
                continue
            if path == "/models":
                return True
            try:
                st = str(r.json().get("status", "")).lower()
            except ValueError:
                st = ""
            if st in ("ok", "running", "ready", "healthy"):
                return True
        except httpx.HTTPError:
            continue
    return False


class OpenAICompatSTT(STTProvider):
    name = "stt-openai"

    def __init__(self, base_url: str, model: str = "", timeout_s: float = 30.0):
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.timeout_s = timeout_s

    async def healthy(self) -> bool:
        try:
            async with httpx.AsyncClient(timeout=3.0) as c:
                return await _any_health_ok(c, self.base_url)
        except httpx.HTTPError:
            return False

    async def transcribe(self, audio: bytes, content_type: str,
                         language: str = "en", turn: Optional[Turn] = None) -> Transcript:
        if not audio:
            raise ProviderError("empty audio upload")
        ext = "webm" if "webm" in (content_type or "") else (
            "wav" if "wav" in (content_type or "") else "ogg" if "ogg" in (content_type or "") else "bin")
        files = {"file": ("clip." + ext, audio, content_type or "application/octet-stream")}
        data = {"response_format": "verbose_json"}
        if self.model:
            data["model"] = self.model
        if language:
            data["language"] = language
        try:
            async with httpx.AsyncClient(timeout=self.timeout_s) as c:
                t0 = time.time()
                r = await c.post(self.base_url + "/audio/transcriptions",
                                 files=files, data=data)
                elapsed = time.time() - t0
        except httpx.TimeoutException as e:
            raise ProviderUnavailable("stt timeout") from e
        except httpx.HTTPError as e:
            raise ProviderUnavailable("stt unreachable: %s" % e) from e
        if r.status_code != 200:
            raise ProviderError("stt rejected audio (%d): %s" % (r.status_code, r.text[:120]))
        try:
            body = r.json()
        except ValueError as e:
            raise ProviderError("stt returned non-JSON body") from e
        segs = body.get("segments") or []
        return Transcript(
            text=(body.get("text") or "").strip(),
            language=body.get("language", language),
            duration_s=float(body.get("duration", 0.0) or 0.0) or elapsed,
            model=body.get("model", self.model or "openai-compat"),
            segments=segs if isinstance(segs, list) else [],
        )


class OpenAICompatTTS(TTSProvider):
    name = "tts-openai"

    def __init__(self, name: str, base_url: str, model: str = "",
                 timeout_s: float = 60.0, language: str = ""):
        self.name = name
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.timeout_s = timeout_s
        # Only sent when explicitly configured: some engines (qwen_tts
        # voice-clone) reject ISO codes and expect full names or omission.
        self.language = language

    async def healthy(self) -> bool:
        try:
            async with httpx.AsyncClient(timeout=3.0) as c:
                return await _any_health_ok(c, self.base_url)
        except httpx.HTTPError:
            return False

    async def synthesize(self, text: str, voice: str = "default",
                         turn: Optional[Turn] = None) -> TtsResult:
        if not text.strip():
            raise ProviderError("empty tts text")
        # NOTE: no response_format field — the live Qwen worker's schema
        # (model/input/voice/language) rejects unknown fields; servers that
        # support format negotiation can be added via a constructor flag
        # when one actually appears.
        body = {
            "input": text[:4000],
            "voice": voice or "default",
        }
        if self.model:
            body["model"] = self.model
        if self.language:
            body["language"] = self.language
        try:
            async with httpx.AsyncClient(timeout=self.timeout_s) as c:
                t0 = time.time()
                r = await c.post(self.base_url + "/audio/speech", json=body)
                elapsed = time.time() - t0
        except httpx.TimeoutException as e:
            raise ProviderUnavailable("tts[%s] timeout" % self.name) from e
        except httpx.HTTPError as e:
            raise ProviderUnavailable("tts[%s] unreachable" % self.name) from e
        if r.status_code != 200:
            raise ProviderError("tts[%s] failed (%d): %s"
                                % (self.name, r.status_code, r.text[:120]))
        ctype = r.headers.get("content-type", "audio/wav")
        if not ctype.startswith("audio/"):
            raise ProviderError("tts[%s] returned non-audio content: %s" % (self.name, ctype))
        return TtsResult(audio=r.content, content_type=ctype, provider=self.name,
                         voice=voice, synthesis_s=elapsed)
