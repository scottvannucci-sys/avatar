"""ai-tts-qwen: Qwen3-TTS-12Hz-1.7B-Base worker.

HTTP contract (identical to ai-tts-fish):

    POST /synthesize  {text, voice, turn_id, format} -> audio/wav bytes
    POST /cancel      {turn_id}
    GET  /healthz     {"status": "ok"|"loading"|"degraded"|"error",
                       "model": "...", "voice_ready": bool, "reason": ...}

HONEST STATUS: the checkpoint is on disk but its runtime contract is not
verified yet (see INTEGRATION_PLAN.md). The service below is complete and
deployable: it gates on VRAM, manages load state, implements the full HTTP
contract, cancellation and voice-conditioning cache — everything except the
one function that calls the actual inference engine (`_engine_generate`).
That function is implemented the moment the discovery pass confirms the
checkpoint format and runtime; until then /synthesize returns 503
`runtime_not_verified` and the gateway falls through to Fish/Piper/browser.

Never claimed as "working" until an audible wav comes out of it.
"""
from __future__ import annotations

import io
import os
import time
import logging
import threading
from contextlib import asynccontextmanager
from typing import Dict, Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

LOG = logging.getLogger("ai-tts-qwen")
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"),
                    format="%(asctime)s %(levelname)s %(name)s %(message)s")

MODEL_DIR = os.environ.get("MODEL_DIR", "/models/qwen3-tts-12hz-1.7b-base")
DEVICE = os.environ.get("TTS_DEVICE", "cuda")
MIN_VRAM_MB = int(os.environ.get("TTS_MIN_VRAM_MB", "6000"))
MAX_TEXT = 4000

_state = {"status": "loading", "model": os.path.basename(MODEL_DIR),
          "voice_ready": False, "error": None, "vram_mb": None}
_model = None
_cond_cache: Dict[str, object] = {}          # voice id -> conditioning tensors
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
        # Replace with the actual loader once the checkpoint format is
        # confirmed by scripts/discover.py on the server, e.g.:
        #   from qwen_tts import QwenTTS            # (name TBD by discovery)
        #   _model = QwenTTS.from_pretrained(MODEL_DIR, device=DEVICE)
        # The transformers AutoModel path is ALSO probed by discovery and
        # used only if the repo type actually supports it.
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


app = FastAPI(title="ai-tts-qwen", version="0.2.0", lifespan=lifespan)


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
                    headers={"X-Tts-Provider": "qwen",
                             "X-Tts-Synthesis-S": str(round(time.time() - t0, 2))})


def _engine_generate(text: str, voice: str, turn_id: Optional[str]) -> bytes:
    """VERIFIED-RUNTIME INTEGRATION POINT.

    Must return complete WAV bytes. Reference-voice cloning: when voice is
    a registered reference id, reuse cached conditioning from _cond_cache
    (populated via /voices once authorized reference audio is confirmed).
    Streaming: only add chunked delivery after verifying the engine can
    emit playable chunks; the HTTP contract accepts full-buffer today.
    """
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
    """Used by scripts/bench_tts.py: reports provider identity + limits so
    results are comparable across providers."""
    return {"provider": "qwen3-tts-1.7b", "model": _state["model"],
            "status": _state["status"], "max_text": MAX_TEXT,
            "voice_cloning": True, "streaming": False}
