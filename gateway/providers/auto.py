"""Contract auto-detection for real-world serving stacks.

A single base URL may expose either:
  - the gateway's "worker" contract (/healthz, /transcribe, /synthesize), or
  - the OpenAI audio contract (/models, /audio/transcriptions, /audio/speech).

AutoSTT/AutoTTS probe both ONCE (health-check path, cached by the registry)
and then delegate to the matching implementation. Explicit
STT_CONTRACT/TTS_*_CONTRACT settings bypass detection.
"""
from __future__ import annotations

import httpx

from .base import ProviderNotConfigured
from .stt_http import HttpSTT
from .openai_audio import OpenAICompatSTT, OpenAICompatTTS
from .tts_impl import WorkerTTS


async def _detect_contract(base_url: str) -> str:
    """'worker' | 'openai' | '' (neither reachable).

    The decisive signal is the ROUTE MAP, not health paths: OpenAI-style
    stacks (/v1/audio/*) also expose /health, so health-first classification
    mislabels them. Priority: openapi route map -> /models -> /healthz."""
    base = base_url.rstrip("/")
    root = base[:-3] if base.endswith("/v1") else base
    # 1. OpenAPI route map: any /v1/audio/* style route -> openai contract
    try:
        async with httpx.AsyncClient(timeout=3.0) as c:
            r = await c.get(root + "/openapi.json")
            if r.status_code == 200:
                try:
                    paths = list(r.json().get("paths", {}).keys())
                except ValueError:
                    paths = []
                if any(("audio/transcriptions" in p or "audio/speech" in p)
                       for p in paths):
                    return "openai"
    except httpx.HTTPError:
        pass
    # 2. OpenAI models listing
    try:
        async with httpx.AsyncClient(timeout=3.0) as c:
            r = await c.get(base + "/models")
            if r.status_code == 200:
                return "openai"
    except httpx.HTTPError:
        pass
    # 3. Worker contract: /healthz (worker-style readiness)
    try:
        async with httpx.AsyncClient(timeout=3.0) as c:
            r = await c.get(base + "/healthz")
            if r.status_code == 200:
                return "worker"
    except httpx.HTTPError:
        pass
    # 4. Last resort: OPTIONS on the canonical OpenAI audio route
    try:
        async with httpx.AsyncClient(timeout=3.0) as c:
            r = await c.request("OPTIONS", base + "/audio/transcriptions")
            if r.status_code < 500:
                return "openai"
    except httpx.HTTPError:
        pass
    return ""


class AutoSTT:
    name = "stt-auto"

    def __init__(self, base_url: str, model: str = "", timeout_s: float = 30.0):
        self.base_url = base_url
        self.model = model
        self.timeout_s = timeout_s
        self._impl = None

    async def _pick(self):
        if self._impl is not None:
            return self._impl
        kind = await _detect_contract(self.base_url)
        if kind == "worker":
            self._impl = HttpSTT(self.base_url, self.timeout_s)
        elif kind == "openai":
            self._impl = OpenAICompatSTT(self.base_url, self.model, self.timeout_s)
        return self._impl

    async def healthy(self) -> bool:
        impl = await self._pick()
        return bool(impl and await impl.healthy())

    async def transcribe(self, audio, content_type, language="en", turn=None):
        impl = await self._pick()
        if impl is None:
            from .base import ProviderUnavailable
            raise ProviderUnavailable(
                "no known STT contract at %s (tried /healthz and /models)"
                % self.base_url)
        return await impl.transcribe(audio, content_type, language, turn=turn)


class AutoTTS:
    name = "tts-auto"

    def __init__(self, name: str, base_url: str, model: str = "", timeout_s: float = 60.0):
        self._label = name
        self.base_url = base_url
        self.model = model
        self.timeout_s = timeout_s
        self._impl = None

    async def _pick(self):
        if self._impl is not None:
            return self._impl
        kind = await _detect_contract(self.base_url)
        if kind == "worker":
            self._impl = WorkerTTS(self._label, self.base_url, self.timeout_s)
        elif kind == "openai":
            self._impl = OpenAICompatTTS(self._label, self.base_url, self.model, self.timeout_s)
        return self._impl

    @property
    def name(self):
        return self._impl.name if self._impl else self._label

    async def healthy(self) -> bool:
        impl = await self._pick()
        return bool(impl and await impl.healthy())

    async def synthesize(self, text, voice="default", turn=None):
        impl = await self._pick()
        if impl is None:
            from .base import ProviderUnavailable
            raise ProviderUnavailable(
                "no known TTS contract at %s (tried /healthz and /models)"
                % self.base_url)
        return await impl.synthesize(text, voice, turn=turn)

    async def cancel(self, turn_id: str) -> None:
        if self._impl is not None:
            await self._impl.cancel(turn_id)
