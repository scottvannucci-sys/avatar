"""ai-stt: faster-whisper STT worker.

POST /transcribe  multipart audio -> {"text","language","duration_s","model","segments"}
GET  /healthz     -> {"status":"ok"|"loading"|"error", "model": "..."}

- Model: Whisper Large v3 Turbo in CTranslate2 format (faster-whisper).
  MODEL_DIR must point at a CT2 model directory (config.json + model.bin).
  The discovery script (scripts/discover.py) verifies the original
  checkpoint and documents conversion if needed; conversion is done
  OUT of band with convert.py — the original snapshot is never modified.
- Audio: decoded/normalized/resampled to 16 kHz mono by faster-whisper's
  decode_audio (ffmpeg/PyAV handles webm/opus from browsers).
- VAD: silero-based filter rejects silence/non-speech; no-speech returns
  HTTP 422 {"detail": {"code": "no_speech"}} so the gateway can say so.
- One model instance; a semaphore serializes GPU work (large-v3-turbo on
  a 24 GB card: fp16 ~6 GB VRAM, plenty of headroom next to other jobs).
"""
from __future__ import annotations

import io
import os
import time
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, File, HTTPException, UploadFile, Form
from fastapi.responses import JSONResponse

LOG = logging.getLogger("ai-stt")
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"),
                    format="%(asctime)s %(levelname)s %(name)s %(message)s")

MODEL_DIR = os.environ.get("MODEL_DIR", "/models/whisper-large-v3-turbo-ct2")
DEVICE = os.environ.get("STT_DEVICE", "cuda")           # cuda | cpu
COMPUTE = os.environ.get("STT_COMPUTE_TYPE", "float16")  # int8 on cpu
MAX_AUDIO_MB = int(os.environ.get("MAX_AUDIO_MB", "10"))
MAX_AUDIO_S = float(os.environ.get("MAX_AUDIO_SECONDS", "30"))
DEFAULT_LANG = os.environ.get("STT_LANGUAGE", "en")

_state = {"status": "loading", "model": os.path.basename(MODEL_DIR), "error": None}
_model = None
_semaphore = None


def _load():
    global _model, _semaphore
    import asyncio
    _semaphore = asyncio.Semaphore(int(os.environ.get("STT_CONCURRENCY", "1")))
    try:
        from faster_whisper import WhisperModel
        t0 = time.time()
        _model = WhisperModel(MODEL_DIR, device=DEVICE, compute_type=COMPUTE)
        _state["status"] = "ok"
        LOG.info("model loaded in %.1fs: %s (%s/%s)", time.time() - t0,
                 MODEL_DIR, DEVICE, COMPUTE)
    except Exception as e:   # pragma: no cover - needs GPU host
        _state["status"] = "error"
        _state["error"] = str(e)
        LOG.exception("model load failed")


@asynccontextmanager
async def lifespan(app):
    import asyncio
    loop = asyncio.get_running_loop()
    loop.run_in_executor(None, _load)
    yield


app = FastAPI(title="ai-stt", version="0.2.0", lifespan=lifespan)


@app.get("/healthz")
async def healthz():
    body = dict(_state)
    body["uptime_s"] = round(time.time() - _START, 1)
    return body


_START = time.time()


@app.post("/transcribe")
async def transcribe(audio: UploadFile = File(...), language: str = Form(DEFAULT_LANG)):
    raw = await audio.read()
    if not raw:
        raise HTTPException(400, detail={"code": "audio_empty", "message": "empty upload"})
    if len(raw) > MAX_AUDIO_MB * 1024 * 1024:
        raise HTTPException(413, detail={"code": "audio_too_large",
                                         "message": "audio exceeds %d MB" % MAX_AUDIO_MB})
    if _model is None:
        if _state["status"] == "error":
            raise HTTPException(503, detail={"code": "model_error",
                                             "message": _state["error"]})
        raise HTTPException(503, detail={"code": "loading", "message": "model still loading"})

    import asyncio
    loop = asyncio.get_running_loop()
    async with _semaphore:
        result = await loop.run_in_executor(None, _transcribe_sync, raw, language)
    if result["code"] == "no_speech":
        return JSONResponse(status_code=422,
                            content={"detail": {"code": "no_speech",
                                                "message": "no speech detected in audio"}})
    return result


def _transcribe_sync(raw: bytes, language: str) -> dict:
    """Runs on the executor thread (blocking GPU/CPU work)."""
    from faster_whisper.audio import decode_audio
    tmp = "/tmp/upload_%d" % (time.time_ns(),)
    try:
        with open(tmp, "wb") as f:
            f.write(raw)
        try:
            audio = decode_audio(tmp, sampling_rate=16000, mono=True)
        except Exception as e:
            raise HTTPException(422, detail={"code": "audio_decode_failed",
                                             "message": "unsupported or corrupt audio: %s" % e})
        duration = float(len(audio)) / 16000.0
        if duration > MAX_AUDIO_S:
            raise HTTPException(413, detail={"code": "audio_too_long",
                                             "message": "audio exceeds %.0fs" % MAX_AUDIO_S})
        t0 = time.time()
        segments, info = _model.transcribe(
            audio,
            language=language if language in ("en", None) else language,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            beam_size=5,
        )
        segs = []
        texts = []
        for s in segments:
            segs.append({"start": round(s.start, 2), "end": round(s.end, 2),
                         "text": s.text.strip()})
            texts.append(s.text.strip())
        text = " ".join(t for t in texts if t).strip()
        infer_s = time.time() - t0
        LOG.info("transcribed %.1fs audio in %.2fs (rtf=%.2f) lang=%s",
                 duration, infer_s, (infer_s / duration) if duration else 0,
                 info.language)
        if not text:
            return {"code": "no_speech"}
        return {
            "code": "ok",
            "text": text,
            "language": info.language,
            "duration_s": round(duration, 2),
            "inference_s": round(infer_s, 3),
            "model": _state["model"],
            "segments": segs,
        }
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass
