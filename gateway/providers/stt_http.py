"""STT provider backed by the ai-stt worker (faster-whisper service).

The worker owns GPU/model concerns; this client speaks a tiny HTTP contract:

    POST {STT_URL}/transcribe   multipart: audio=<file>, language=en
    -> 200 {"text": "...", "language": "en", "duration_s": 3.2,
            "model": "whisper-large-v3-turbo", "segments": [...]}
    -> 4xx/5xx with {"detail": "..."} on rejection (silence, corrupt, ...)

    GET  {STT_URL}/healthz -> 200 {"status": "ok", "model": "..."}
"""
from __future__ import annotations

import time
from typing import Optional

import httpx

from .base import STTProvider, Transcript, ProviderError, ProviderUnavailable
from ..turns import Turn


class HttpSTT(STTProvider):
    def __init__(self, base_url: str, timeout_s: float = 30.0):
        self.base_url = base_url.rstrip("/")
        self.timeout_s = timeout_s
        self._model: Optional[str] = None

    async def healthy(self) -> bool:
        try:
            async with httpx.AsyncClient(timeout=3.0) as c:
                r = await c.get(self.base_url + "/healthz")
                if r.status_code == 200:
                    self._model = r.json().get("model")
                    return True
        except (httpx.HTTPError, ValueError):
            pass
        return False

    async def transcribe(self, audio: bytes, content_type: str,
                         language: str = "en", turn: Optional[Turn] = None) -> Transcript:
        if not audio:
            raise ProviderError("empty audio upload")
        files = {"audio": ("audio.bin", audio, content_type or "application/octet-stream")}
        data = {"language": language}
        try:
            async with httpx.AsyncClient(timeout=self.timeout_s) as c:
                t0 = time.time()
                r = await c.post(self.base_url + "/transcribe", files=files, data=data)
                elapsed = time.time() - t0
        except httpx.TimeoutException as e:
            raise ProviderUnavailable("stt timeout after %.1fs" % self.timeout_s) from e
        except httpx.HTTPError as e:
            raise ProviderUnavailable("stt unreachable: %s" % e) from e

        if r.status_code != 200:
            detail = ""
            try:
                detail = r.json().get("detail", "")
            except ValueError:
                detail = r.text[:200]
            raise ProviderError("stt rejected audio (%d): %s" % (r.status_code, detail))
        body = r.json()
        t = Transcript(
            text=body.get("text", ""),
            language=body.get("language", language),
            duration_s=float(body.get("duration_s", 0.0)),
            model=body.get("model", self._model or "unknown"),
            segments=body.get("segments", []) or [],
        )
        t.duration_s = t.duration_s or elapsed
        return t
