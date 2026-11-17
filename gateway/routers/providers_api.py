"""Direct provider endpoints (satellites without WS, benchmarks, tests).

POST /api/stt       multipart audio -> transcript JSON
POST /api/tts       json {text, voice}  -> audio bytes (walks the chain)
POST /api/tts/cancel json {turn_id}
POST /api/chat      json {text, session_id?} -> {response}  (non-stream)
POST /api/chat/stream  SSE deltas
"""
from __future__ import annotations

from typing import Optional, Tuple

from fastapi import APIRouter, Depends, File, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel

from ..auth import require_device
from ..providers.base import (ProviderError, ProviderNotConfigured,
                              ProviderUnavailable)
from ..providers.registry import get_registry
from ..routers.common import http_error, limiter
from ..sessions import get_sessions
from ..settings import get_settings

router = APIRouter(prefix="/api", tags=["providers"])


class TtsBody(BaseModel):
    text: str
    voice: str = "default"
    turn_id: Optional[str] = None


class ChatBody(BaseModel):
    text: str
    session_id: Optional[str] = None


@router.post("/stt")
async def stt(request: Request, audio: UploadFile = File(...),
              device: Tuple[str, str] = Depends(require_device),
              language: str = "en"):
    if not limiter.allow(device[0]):
        raise http_error(429, "rate_limited", "too many requests")
    s = get_settings()
    raw = await audio.read()
    if not raw:
        raise http_error(400, "audio_empty", "audio upload is empty")
    if len(raw) > s.max_audio_mb * 1024 * 1024:
        raise http_error(413, "audio_too_large", "audio exceeds %d MB" % s.max_audio_mb)
    try:
        t = await get_registry().stt.transcribe(raw, audio.content_type or "", language)
    except ProviderNotConfigured as e:
        raise http_error(501, "stt_not_configured", str(e))
    except ProviderUnavailable as e:
        raise http_error(502, "stt_unavailable", str(e))
    except ProviderError as e:
        raise http_error(422, "stt_rejected", str(e))
    return {"text": t.text, "language": t.language, "duration_s": t.duration_s,
            "model": t.model, "segments": t.segments}


@router.post("/tts")
async def tts(body: TtsBody, device: Tuple[str, str] = Depends(require_device)):
    if not limiter.allow(device[0]):
        raise http_error(429, "rate_limited", "too many requests")
    registry = get_registry()
    picked = await registry.first_healthy_tts()
    if picked is None:
        raise http_error(503, "tts_unavailable",
                         "no TTS provider healthy; client should use browser fallback")
    name, provider = picked
    try:
        result = await provider.synthesize(body.text, body.voice)
    except ProviderNotConfigured as e:
        raise http_error(501, "tts_not_configured", str(e))
    except ProviderUnavailable as e:
        raise http_error(502, "tts_unavailable", str(e))
    except ProviderError as e:
        raise http_error(422, "tts_failed", str(e))
    return Response(content=result.audio, media_type=result.content_type,
                    headers={"X-Tts-Provider": result.provider,
                             "X-Tts-Synthesis-S": str(result.synthesis_s)})


@router.post("/tts/cancel")
async def tts_cancel(body: dict, device: Tuple[str, str] = Depends(require_device)):
    turn_id = body.get("turn_id")
    if not turn_id:
        raise http_error(400, "bad_request", "turn_id required")
    for _name, provider in get_registry().tts_chain():
        await provider.cancel(turn_id)
    return {"turn_id": turn_id, "cancelled": True}


@router.post("/chat")
async def chat(body: ChatBody, device: Tuple[str, str] = Depends(require_device)):
    if not limiter.allow(device[0]):
        raise http_error(429, "rate_limited", "too many requests")
    sessions = get_sessions()
    if body.session_id:
        session = sessions.get_session(body.session_id)
        if session is None:
            raise http_error(404, "unknown_session", "no such session")
    else:
        session = sessions.session_for(device[0])
    try:
        llm = get_registry().llm
    except ProviderNotConfigured as e:
        raise http_error(501, "llm_not_configured", str(e))
    session.add_history("user", body.text)
    try:
        reply = await llm.complete(session.llm_messages(get_settings().llm_system_prompt),
                                   turn=None)
    except ProviderUnavailable as e:
        raise http_error(502, "llm_unavailable", str(e))
    except ProviderError as e:
        raise http_error(422, "llm_failed", str(e))
    session.add_history("assistant", reply)
    return {"session_id": session.id, "response": reply}


@router.post("/chat/stream")
async def chat_stream(body: ChatBody, device: Tuple[str, str] = Depends(require_device)):
    """SSE: data: {delta chunks} then data: [DONE]."""
    sessions = get_sessions()
    session = (sessions.get_session(body.session_id) if body.session_id
               else sessions.session_for(device[0]))
    if session is None:
        raise http_error(404, "unknown_session", "no such session")
    try:
        llm = get_registry().llm
    except ProviderNotConfigured as e:
        raise http_error(501, "llm_not_configured", str(e))
    session.add_history("user", body.text)

    async def gen():
        parts = []
        try:
            async for chunk in llm.stream(session.llm_messages(get_settings().llm_system_prompt),
                                          turn=None):
                if chunk.text:
                    parts.append(chunk.text)
                    yield "data: %s\n\n" % _jstr({"delta": chunk.text})
                if chunk.done:
                    break
        except (ProviderUnavailable, ProviderError) as e:
            yield "data: %s\n\n" % _jstr({"error": str(e)})
        reply = "".join(parts)
        session.add_history("assistant", reply)
        yield "data: %s\n\n" % _jstr({"done": True, "response": reply})
        yield "data: [DONE]\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream")


def _jstr(obj: dict) -> str:
    import json
    return json.dumps(obj, ensure_ascii=False)
