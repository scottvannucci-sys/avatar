"""Test-double backends speaking the REAL worker contracts.

Clearly labeled test infrastructure (NOT a mock mode in the product):
implements the same HTTP contracts the GPU workers expose so the full
browser -> gateway -> STT -> LLM -> TTS loop can be exercised end-to-end
on machines without GPUs. The gateway is unaware it is talking to doubles.

    :8199/transcribe            multipart audio -> fixed transcript
    :8199/v1/models             OpenAI-compatible model list
    :8199/v1/chat/completions   OpenAI-compatible chat (stream + non-stream)
    :8199/synthesize            {text, voice} -> small valid WAV
    :8199/healthz

Run:  .venv/Scripts/python -m uvicorn tests.fake_backends:app --port 8199
"""
from __future__ import annotations

import io
import json
import os
import struct
import time
import wave

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

app = FastAPI(title="fake-backends", version="0.1.0")
START = time.time()

REPLY = os.environ.get("FAKE_LLM_REPLY", "The office lights are on and the temperature is twenty one degrees.")
TRANSCRIPT = os.environ.get("FAKE_STT_TEXT", "are the lights on in the office")
LATENCY_S = float(os.environ.get("FAKE_LATENCY_S", "0.15"))


def _wav(seconds: float = 1.0, rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    w = wave.open(buf, "wb")
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(rate)
    frames = int(rate * seconds)
    # gentle 220Hz beep so amplitude analysis sees real audio
    data = b"".join(
        struct.pack("<h", int(9000 * (0.6 + 0.4 * time.time() * 0 % 1))) for _ in range(0)
    )
    import math
    data = b"".join(struct.pack("<h", int(9000 * math.sin(2 * math.pi * 220 * i / rate)))
                    for i in range(frames))
    w.writeframes(data)
    w.close()
    return buf.getvalue()


class ChatBody(BaseModel):
    model: str = "fake-glm"
    messages: list = []
    stream: bool = False


@app.get("/healthz")
async def healthz():
    return {"status": "ok", "kind": "test-double", "uptime_s": round(time.time() - START, 1)}


@app.post("/transcribe")
async def transcribe(audio: UploadFile = File(...), language: str = Form("en")):
    raw = await audio.read()
    if not raw:
        raise HTTPException(400, detail={"code": "audio_empty", "message": "empty"})
    time.sleep(LATENCY_S)
    return {"text": TRANSCRIPT, "language": language, "duration_s": 1.4,
            "model": "fake-whisper-large-v3-turbo",
            "segments": [{"start": 0.0, "end": 1.4, "text": TRANSCRIPT}]}


@app.get("/v1/models")
async def models():
    return {"data": [{"id": "fake-glm-5.3-flash"}]}


@app.post("/v1/chat/completions")
async def chat(body: ChatBody):
    time.sleep(LATENCY_S)
    if not body.stream:
        return {"choices": [{"message": {"role": "assistant",
                                         "content": REPLY}}]}
    def sse():
        words = REPLY.split(" ")
        for i, wd in enumerate(words):
            piece = wd + (" " if i < len(words) - 1 else "")
            yield "data: %s\n\n" % json.dumps({
                "choices": [{"delta": {"content": piece}}]
            })
        yield "data: [DONE]\n\n"
    return StreamingResponse(sse(), media_type="text/event-stream")


class TtsBody(BaseModel):
    text: str
    voice: str = "default"
    turn_id: str | None = None
    format: str = "wav"


@app.post("/synthesize")
async def synthesize(body: TtsBody):
    if not body.text.strip():
        raise HTTPException(400, detail={"code": "empty_text", "message": "no text"})
    time.sleep(LATENCY_S)
    duration = max(0.8, min(8.0, len(body.text) * 0.055))
    wav = _wav(duration)
    return Response(content=wav, media_type="audio/wav",
                    headers={"X-Tts-Provider": "fake-qwen",
                             "X-Tts-Duration-S": str(round(duration, 2)),
                             "X-Tts-Synthesis-S": str(round(duration * 0.1, 2))})
