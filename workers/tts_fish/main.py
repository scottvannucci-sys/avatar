"""ai-tts-fish: Fish Audio S2-Pro worker (optional premium profile).

Same HTTP contract as ai-tts-qwen. Differences per requirements:
- substantial VRAM: refuses to load unless TTS_MIN_VRAM_MB is free
  (default 16000 MB for this profile),
- never started automatically: compose profile `tts-fish`,
- reference voices supported via the same conditioning-cache pattern.

The engine integration point follows the same verified-runtime rule as the
Qwen worker: wired after the on-server discovery pass confirms the
installed inference runtime; /synthesize returns 503 until then.
"""
from __future__ import annotations

import os
import time
import logging
import threading
from contextlib import asynccontextmanager
from typing import Dict, Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

LOG = logging.getLogger("ai-tts-fish")
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"),
                    format="%(asctime)s %(levelname)s %(name)s %(message)s")

MODEL_DIR = os.environ.get("MODEL_DIR", "/models/fish-s2-pro")
DEVICE = os.environ.get("TTS_DEVICE", "cuda")
MIN_VRAM_MB = int(os.environ.get("TTS_MIN_VRAM_MB", "16000"))
MAX_TEXT = 4000

_state = {"status": "loading", "model": os.path.basename(MODEL_DIR),
          "voice_ready": False, "error": None, "vram_mb": None}
_model = None
_cond_cache: Dict[str, object] = {}
_cancelled: set = set()
_lock = threading.Lock()


def _vram_free_mb() -> Optional[int]:
    try:
        import torch
        if torch.cuda.is_available():
            free, _total = torch.cuda.mem_get_info()
            return int(free // (1024 * 1024))
    except Exception:
        pass
    return None


def _load():
    global _model
    free = _vram_free_mb()
    _state["vram_mb"] = free
    if free is not None and free < MIN_VRAM_MB:
        _state["status"] = "degraded"
        _state["error"] = ("insufficient VRAM: %d MB free, need >= %d MB"
                           % (free, MIN_VRAM_MB))
        LOG.warning(_state["error"])
        return
    try:
        # --- VERIFIED-RUNTIME INTEGRATION POINT ---------------------------
        # Fish Audio S2-Pro runtime loader goes here once discovery
        # confirms the installed inference runtime and entry point.
        raise NotImplementedError("runtime contract pending on-server verification")
    except NotImplementedError:
        _state["status"] = "degraded"
        _state["error"] = "runtime_not_verified"
        LOG.warning("model files present but inference runtime not verified yet")
    except Exception as e:   # pragma: no cover
        _state["status"] = "error"
        _state["error"] = str(e)
        LOG.exception("load failed")


@asynccontextmanager
async def lifespan(app):
    import asyncio
    asyncio.get_running_loop().run_in_executor(None, _load)
    yield


app = FastAPI(title="ai-tts-fish", version="0.2.0", lifespan=lifespan)


class SynthBody(BaseModel):
    text: str
    voice: str = "default"
    turn_id: Optional[str] = None
    format: str = "wav"


@app.get("/healthz")
async def healthz():
    body = dict(_state)
    body["uptime_s"] = round(time.time() - _START, 1)
    return body


_START = time.time()


@app.post("/synthesize")
async def synthesize(body: SynthBody):
    text = (body.text or "").strip()[:MAX_TEXT]
    if not text:
        raise HTTPException(400, detail={"code": "empty_text", "message": "no text"})
    if _model is None:
        raise HTTPException(503, detail={
            "code": "runtime_not_verified" if _state.get("error") == "runtime_not_verified"
            else _state["status"],
            "message": _state.get("error") or "model loading",
        })
    if body.turn_id and body.turn_id in _cancelled:
        _cancelled.discard(body.turn_id)
        raise HTTPException(499, detail={"code": "cancelled", "message": "turn cancelled"})
    t0 = time.time()
    wav = _engine_generate(text, body.voice, body.turn_id)
    if body.turn_id and body.turn_id in _cancelled:
        raise HTTPException(499, detail={"code": "cancelled", "message": "cancelled during synthesis"})
    LOG.info("synthesized %d chars in %.2fs", len(text), time.time() - t0)
    return Response(content=wav, media_type="audio/wav",
                    headers={"X-Tts-Provider": "fish",
                             "X-Tts-Synthesis-S": str(round(time.time() - t0, 2))})


def _engine_generate(text: str, voice: str, turn_id: Optional[str]) -> bytes:
    """VERIFIED-RUNTIME INTEGRATION POINT — see workers/tts_qwen/main.py."""
    raise HTTPException(503, detail={"code": "runtime_not_verified",
                                     "message": "engine not wired yet; see INTEGRATION_PLAN.md"})


@app.post("/cancel")
async def cancel(body: dict):
    tid = body.get("turn_id")
    if tid:
        with _lock:
            _cancelled.add(tid)
        if len(_cancelled) > 256:
            _cancelled.clear()
    return {"cancelled": True}


@app.get("/benchmark")
async def benchmark():
    return {"provider": "fish-s2-pro", "model": _state["model"],
            "status": _state["status"], "max_text": MAX_TEXT,
            "voice_cloning": True, "streaming": False}
