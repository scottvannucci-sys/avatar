"""TTS providers.

Two remote workers (Qwen3-TTS, Fish) speaking one HTTP contract, plus a
local Piper subprocess provider. The gateway's TTS chain walks this
preference order and the frontend browser-TTS is the final fallback when
the whole chain is unavailable (structured 503, never a silent failure).

Worker contract (both ai-tts-qwen and ai-tts-fish):

    POST {TTS_URL}/synthesize  json: {text, voice, turn_id, format}
    -> 200 audio bytes (Content-Type: audio/wav | audio/mpeg)
       X-Tts-Provider, X-Tts-Duration-S headers optional
    -> 503 when model not loaded / insufficient VRAM
    -> 4xx on bad input

    POST {TTS_URL}/cancel  json: {turn_id}   (best-effort)

    GET  {TTS_URL}/healthz -> {"status":"ok"|"degraded", "model": "...",
                               "voice_ready": bool}
"""
from __future__ import annotations

import subprocess   # nosec - fixed argv, no shell
import time
from pathlib import Path
from typing import Optional

import httpx

from .base import TTSProvider, TtsResult, ProviderError, ProviderUnavailable, ProviderNotConfigured
from ..turns import Turn


class WorkerTTS(TTSProvider):
    """Client for a GPU TTS worker (qwen or fish)."""

    def __init__(self, name: str, base_url: str, timeout_s: float = 60.0):
        self.name = name
        self.base_url = base_url.rstrip("/")
        self.timeout_s = timeout_s

    async def healthy(self) -> bool:
        try:
            async with httpx.AsyncClient(timeout=3.0) as c:
                r = await c.get(self.base_url + "/healthz")
                return r.status_code == 200 and r.json().get("status") == "ok"
        except (httpx.HTTPError, ValueError):
            return False

    async def synthesize(self, text: str, voice: str = "default",
                         turn: Optional[Turn] = None) -> TtsResult:
        if not text.strip():
            raise ProviderError("empty tts text")
        payload = {"text": text[:4000], "voice": voice,
                   "turn_id": turn.id if turn else None, "format": "wav"}
        headers = {"X-Turn-Id": turn.id} if turn else {}
        try:
            async with httpx.AsyncClient(timeout=self.timeout_s) as c:
                t0 = time.time()
                r = await c.post(self.base_url + "/synthesize", json=payload,
                                 headers=headers)
                elapsed = time.time() - t0
        except httpx.TimeoutException as e:
            raise ProviderUnavailable("tts[%s] timeout" % self.name) from e
        except httpx.HTTPError as e:
            raise ProviderUnavailable("tts[%s] unreachable" % self.name) from e

        if r.status_code == 503:
            raise ProviderUnavailable("tts[%s] not ready: %s" % (self.name, r.text[:120]))
        if r.status_code != 200:
            raise ProviderError("tts[%s] failed (%d): %s" % (self.name, r.status_code, r.text[:120]))

        ctype = r.headers.get("content-type", "audio/wav")
        return TtsResult(
            audio=r.content,
            content_type=ctype,
            provider=self.name,
            voice=voice,
            duration_s=float(r.headers.get("x-tts-duration-s", 0) or 0),
            synthesis_s=elapsed,
        )

    async def cancel(self, turn_id: str) -> None:
        try:
            async with httpx.AsyncClient(timeout=3.0) as c:
                await c.post(self.base_url + "/cancel", json={"turn_id": turn_id})
        except httpx.HTTPError:
            pass


class PiperTTS(TTSProvider):
    """CPU fallback via the piper CLI:  piper --model voice.onnx --output_file -"""

    def __init__(self, piper_bin: str, voice_path: str):
        if not piper_bin or not voice_path:
            raise ProviderNotConfigured("piper requires PIPER_BIN and PIPER_VOICE")
        self.piper_bin = piper_bin
        self.voice_path = voice_path

    async def healthy(self) -> bool:
        return Path(self.piper_bin).exists() and Path(self.voice_path).exists()

    async def synthesize(self, text: str, voice: str = "default",
                         turn: Optional[Turn] = None) -> TtsResult:
        if not text.strip():
            raise ProviderError("empty tts text")
        t0 = time.time()
        try:
            proc = await _run_piper(self.piper_bin, self.voice_path, text[:4000])
        except FileNotFoundError as e:
            raise ProviderUnavailable("piper binary missing") from e
        elapsed = time.time() - t0
        if proc.returncode != 0 or not proc.stdout:
            raise ProviderError("piper failed (%d): %s"
                                % (proc.returncode, proc.stderr[:120]))
        return TtsResult(audio=proc.stdout, content_type="audio/wav",
                         provider="piper", voice=Path(self.voice_path).stem,
                         synthesis_s=elapsed)


async def _run_piper(piper_bin: str, voice_path: str, text: str) -> subprocess.CompletedProcess:
    import asyncio

    proc = await asyncio.create_subprocess_exec(
        piper_bin, "--model", voice_path, "--output_file", "-",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    out, err = await proc.communicate(text.encode("utf-8"))
    return subprocess.CompletedProcess(proc.args, proc.returncode, out, err)
