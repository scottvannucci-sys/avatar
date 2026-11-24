"""The full voice turn pipeline (Phase 5).

POST /api/turn
  - multipart: audio=<webm|wav|ogg|...>  (voice turn)   OR
  - json: {"text": "..."}                                (text turn)
  Headers/query: device id + token (auth.py).

Flow (voice):
  upload -> validate -> STT -> assistant.transcript(user)
         -> THINKING -> LLM stream -> assistant.response (+audio_url when TTS)
         -> SPEAKING (client plays /api/turn/{id}/audio)
Client returns to IDLE on playback end (existing v0.1 behavior) and tells
the gateway via a WS hint frame.

Stale-turn safety: every event carries turn_id; creating a new turn for the
device auto-cancels the previous active one; the LLM stream and TTS checks
`turn.is_cancelled` between steps and aborts.
"""
from __future__ import annotations

import logging
import os
import re
import time
from typing import Dict, Optional, Tuple

from fastapi import APIRouter, Depends, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse, Response

from ..auth import require_device
from ..events import ALL_EVENTS, envelope as make_envelope
from ..hub import hub
from ..providers.base import (ProviderError, ProviderNotConfigured,
                              ProviderUnavailable)
from ..providers.registry import get_registry
from ..routers.common import http_error, limiter
from ..sessions import get_sessions
from ..settings import get_settings
from ..turns import get_turns

log_turn = logging.getLogger("gateway.turn")
router = APIRouter(prefix="/api/turn", tags=["turn"])

# turn_id -> (bytes, content_type, provider); small, bounded, TTL-scavenged
_AUDIO_CACHE: Dict[str, Tuple[bytes, str, str, float]] = {}
_AUDIO_TTL_S = 600.0


def _cache_audio(turn_id: str, audio: bytes, content_type: str, provider: str) -> None:
    now = time.time()
    if len(_AUDIO_CACHE) > 64:                        # bounded
        for k in [k for k, v in _AUDIO_CACHE.items() if now - v[3] > _AUDIO_TTL_S]:
            _AUDIO_CACHE.pop(k, None)
        if len(_AUDIO_CACHE) > 64:
            oldest = sorted(_AUDIO_CACHE.items(), key=lambda kv: kv[1][3])[:16]
            for k, _ in oldest:
                _AUDIO_CACHE.pop(k, None)
    _AUDIO_CACHE[turn_id] = (audio, content_type, provider, now)



def _trim_segment_silence(audio: bytes, content_type: str) -> bytes:
    """Conservatively trim PCM WAV boundary silence for progressive TTS."""
    if os.environ.get("VOICE_TRIM_SILENCE", "1").lower() in ("0", "false", "no"):
        return audio

    if "wav" not in (content_type or "").lower():
        return audio

    try:
        import io
        import wave
        import math
        from array import array

        with wave.open(io.BytesIO(audio), "rb") as wav:
            if wav.getcomptype() != "NONE" or wav.getnchannels() != 1:
                return audio
            if wav.getsampwidth() != 2:
                return audio

            rate = wav.getframerate()
            frames = wav.getnframes()
            pcm = wav.readframes(frames)

        if rate <= 0 or frames < rate // 2:
            return audio

        samples = array("h")
        samples.frombytes(pcm)

        # The gateway runs on little-endian Linux.
        import sys
        if sys.byteorder != "little":
            samples.byteswap()

        window = max(1, rate // 100)  # 10 ms
        threshold = 0.015

        levels = []
        for start in range(0, len(samples), window):
            block = samples[start:start + window]
            if not block:
                break
            rms = math.sqrt(sum(s * s for s in block) / len(block)) / 32768.0
            levels.append(rms)

        active = [i for i, level in enumerate(levels) if level > threshold]
        if not active:
            return audio

        keep_lead = int(rate * 0.030)
        keep_tail = int(rate * 0.060)

        first = active[0] * window
        last = min(len(samples), (active[-1] + 1) * window)

        start = max(0, first - keep_lead)
        end = min(len(samples), last + keep_tail)

        if end <= start or end - start < rate // 4:
            return audio

        if start == 0 and end == len(samples):
            return audio

        trimmed = samples[start:end]

        if sys.byteorder != "little":
            trimmed.byteswap()

        output = io.BytesIO()
        with wave.open(output, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(rate)
            wav.writeframes(trimmed.tobytes())

        return output.getvalue()

    except Exception:
        log_turn.exception("segment silence trimming failed; preserving original WAV")
        return audio


@router.post("")
async def create_turn(
    request: Request,
    device: Tuple[str, Optional[str]] = Depends(require_device),
    audio: Optional[UploadFile] = File(None),
    text: Optional[str] = Form(None),
    language: str = Form("en"),
):
    device_id, _ = device
    s = get_settings()
    if not limiter.allow(device_id):
        raise http_error(429, "rate_limited", "too many turns; slow down")

    sessions = get_sessions()
    session = sessions.session_for(
        device_id,
        name=request.query_params.get("name", ""),
        room=request.query_params.get("room", ""),
        device_type=request.query_params.get("type", ""),
    )
    turn = get_turns().create(device_id, session.id, source="voice" if audio else "text")

    raw_audio: Optional[bytes] = None
    content_type = ""
    if audio is not None:
        raw_audio = await audio.read()
        content_type = audio.content_type or "application/octet-stream"
        if len(raw_audio) > s.max_audio_mb * 1024 * 1024:
            get_turns().finish(turn.id, "failed")
            raise http_error(413, "audio_too_large", "audio exceeds %d MB" % s.max_audio_mb)
        if not raw_audio:
            get_turns().finish(turn.id, "failed")
            raise http_error(400, "audio_empty", "audio upload is empty")
    elif not text or not text.strip():
        get_turns().finish(turn.id, "failed")
        raise http_error(400, "empty_turn", "provide audio or text")

    return await _pipeline(session, turn, raw_audio, content_type,
                           (text or "").strip() if text else "", language or s.stt_language)


@router.post("/text")
async def create_text_turn(
    request: Request,
    device: Tuple[str, Optional[str]] = Depends(require_device),
):
    """Text turn (no audio): JSON {text, language?}. Used by tests, future
    headless satellites, and quick dev checks."""
    device_id, _ = device
    try:
        body = await request.json()
    except Exception:
        raise http_error(400, "bad_json", "body must be JSON")
    text = (body.get("text") or "").strip()
    if not text:
        raise http_error(400, "empty_turn", "text is required")
    s = get_settings()
    if not limiter.allow(device_id):
        raise http_error(429, "rate_limited", "too many turns; slow down")
    sessions = get_sessions()
    session = sessions.session_for(device_id,
                                   name=request.query_params.get("name", ""),
                                   room=request.query_params.get("room", ""),
                                   device_type=request.query_params.get("type", ""))
    turn = get_turns().create(device_id, session.id, source="text")
    return await _pipeline(session, turn, None, "", text,
                           body.get("language") or s.stt_language)


async def _pipeline(session, turn, raw_audio: Optional[bytes], content_type: str,
                    text: str, language: str):
    """Shared voice/text pipeline: STT -> LLM -> TTS with cancellation."""
    device_id = session.device.device_id
    s = get_settings()
    registry = get_registry()
    turns = get_turns()

    def emit(event: str, payload: dict, tid: Optional[str] = None):
        hub.emit(session, event, payload, tid or turn.id)   # sync: hub.emit is sync

    # ---- user transcript + history (identical contract for voice+text) --
    user_text = (text or "").strip()
    if raw_audio is not None:
        emit("assistant.state_changed", {"state": "listening", "stage": "stt"})
        st_stage = turn.stage("stt")
        try:
            transcript = await registry.stt.transcribe(
                raw_audio, content_type, language or s.stt_language, turn=turn)
        except ProviderNotConfigured as e:
            st_stage.done(False, str(e))
            turns.finish(turn.id, "failed")
            emit("assistant.error", {"message": "speech-to-text not configured on gateway"})
            emit("assistant.state_changed", {"state": "idle"})
            return JSONResponse({"turn_id": turn.id, "error": "stt_not_configured"}, status_code=501)
        except (ProviderUnavailable, ProviderError) as e:
            st_stage.done(False, str(e))
            turns.finish(turn.id, "failed")
            emit("assistant.error", {"message": "transcription failed: %s" % e})
            emit("assistant.state_changed", {"state": "idle"})
            return JSONResponse({"turn_id": turn.id, "error": "stt_failed"}, status_code=502)
        st_stage.done(True, "model=%s" % transcript.model)

        if turn.is_cancelled:
            turns.finish(turn.id, "cancelled")
            return JSONResponse({"turn_id": turn.id, "cancelled": True})

        if transcript.is_empty:
            turns.finish(turn.id, "done")
            emit("assistant.error", {"message": "I did not catch that — no speech detected"})
            emit("assistant.state_changed", {"state": "idle"})
            return JSONResponse({"turn_id": turn.id, "transcript": "", "empty": True})

        user_text = transcript.text

    # ---- user transcript + history (identical contract for voice+text) --
    if user_text:
        emit("assistant.transcript", {
            "role": "user", "text": user_text,
            "duration_s": transcript.duration_s if raw_audio is not None else 0.0,
            "stt_model": transcript.model if raw_audio is not None else None,
        })
        session.add_history("user", user_text)

    # ---- THINKING + LLM ----------------------------------------------
    if turn.is_cancelled:
        turns.finish(turn.id, "cancelled")
        return JSONResponse({"turn_id": turn.id, "cancelled": True})
    emit("assistant.state_changed", {"state": "thinking"})
    llm_stage = turn.stage("llm")
    try:
        llm = registry.llm
    except ProviderNotConfigured as e:
        llm_stage.done(False, str(e))
        turns.finish(turn.id, "failed")
        emit("assistant.error", {"message": "no conversational backend configured"})
        emit("assistant.state_changed", {"state": "idle"})
        return JSONResponse({"turn_id": turn.id, "error": "llm_not_configured"}, status_code=501)

    reply_parts = []
    first_token_at = None
    try:
        messages = session.llm_messages(s.llm_system_prompt)
        async for chunk in llm.stream(messages, turn):
            if turn.is_cancelled:
                llm_stage.done(False, "cancelled")
                turns.finish(turn.id, "cancelled")
                emit("assistant.audio_finished", {"source": "speech", "cancelled": True})
                return JSONResponse({"turn_id": turn.id, "cancelled": True})
            if chunk.text and first_token_at is None:
                first_token_at = time.time()
                llm_stage.done(True, "first token")     # keep timing granular below
            if chunk.text:
                reply_parts.append(chunk.text)
    except ProviderUnavailable as e:
        llm_stage.done(False, str(e))
        turns.finish(turn.id, "failed")
        emit("assistant.error", {"message": "conversational backend unavailable: %s" % e})
        emit("assistant.state_changed", {"state": "idle"})
        return JSONResponse({"turn_id": turn.id, "error": "llm_unavailable"}, status_code=502)
    except ProviderError as e:
        llm_stage.done(False, str(e))
        turns.finish(turn.id, "failed")
        emit("assistant.error", {"message": "conversation failed: %s" % e})
        emit("assistant.state_changed", {"state": "idle"})
        return JSONResponse({"turn_id": turn.id, "error": "llm_failed"}, status_code=502)

    reply = "".join(reply_parts).strip()
    if not reply:
        llm_stage.done(False, "empty completion")
        turns.finish(turn.id, "failed" if not turn.is_cancelled else "cancelled")
        if turn.is_cancelled:
            return JSONResponse({"turn_id": turn.id, "cancelled": True})
        emit("assistant.error", {"message": "the model returned an empty response"})
        emit("assistant.state_changed", {"state": "idle"})
        return JSONResponse({"turn_id": turn.id, "error": "llm_empty"}, status_code=502)

    llm_stage.done(True, "%d chars" % len(reply))
    session.add_history("assistant", reply)

    # ---- TTS ----------------------------------------------------------
    emit("assistant.response", {"text": reply, "turn_id": turn.id})
    audio_url = None
    tts_stage = turn.stage("tts")
    from ..log import log as _log
    _log(log_turn, "info", "tts stage start",
         turn_id=turn.id, timeout_s=s.tts_timeout_s)

    def speech_text(t: str) -> str:
        """Strip markdown noise so the voice reads clean prose, and cap the
        spoken length: shorter synthesis = lower latency = playback lands
        inside mobile autoplay gesture windows."""
        import re
        t = re.sub(r"[*_`#>]+", "", t)
        t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)   # [text](url) -> text
        t = re.sub(r"\s*\n+\s*", " ", t)
        t = t.strip()
        return t

    progressive = os.environ.get("VOICE_PROGRESSIVE_TTS", "0").lower() in ("1", "true", "yes")
    segment_count = 0
    first_segment_ms = None

    def split_speech(value: str):
        """Prefer complete sentences for natural progressive TTS."""
        value = speech_text(value)
        if not value:
            return []

        target = 200
        max_length = 300
        parts = []
        current = ""

        def append_piece(piece):
            nonlocal current
            piece = piece.strip()
            if not piece:
                return

            if current and len(current) + 1 + len(piece) > target:
                parts.append(current)
                current = ""

            current = (current + " " + piece).strip()

        sentences = re.split(r"(?<=[.!?])\s+", value)

        for sentence in sentences:
            sentence = sentence.strip()
            if not sentence:
                continue

            if len(sentence) <= max_length:
                append_piece(sentence)
                continue

            # Long sentences: prefer natural clause boundaries.
            clauses = re.split(r"(?<=[,;:])\s+", sentence)

            for clause in clauses:
                clause = clause.strip()
                if not clause:
                    continue

                # Exceptionally long clauses need a word-boundary fallback.
                while len(clause) > max_length:
                    cut = clause.rfind(" ", 0, max_length + 1)
                    if cut < 50:
                        cut = max_length

                    append_piece(clause[:cut])
                    clause = clause[cut:].strip()

                if clause:
                    append_piece(clause)

        if current:
            parts.append(current)

        return parts

    try:
        picked = await registry.first_healthy_tts()
        if picked is None or turn.is_cancelled:
            tts_stage.done(False, "no healthy tts provider")
        else:
            name, provider = picked
            voice = registry.voice_for(name, session.device.voice or "default")
            gate = registry.tts_gate(name)
            import asyncio
            try:
                # Serialize per worker AND bound the wait: if another
                # synthesis holds the worker, the browser voice fallback
                # takes over rather than hanging the turn.
                await asyncio.wait_for(gate.acquire(), timeout=s.tts_timeout_s)
            except asyncio.TimeoutError:
                tts_stage.done(False, "tts busy (synthesis in flight)")
            else:
                try:
                    if turn.is_cancelled:
                        tts_stage.done(False, "cancelled")
                    else:
                        if progressive:
                            for index, part in enumerate(split_speech(reply)):
                                if turn.is_cancelled:
                                    break
                                result = await provider.synthesize(part, voice=voice, turn=turn)
                                if turn.is_cancelled:
                                    break
                                key = "%s_segment_%d" % (turn.id, index)
                                segment_audio = _trim_segment_silence(
                                    result.audio, result.content_type)
                                _cache_audio(key, segment_audio, result.content_type, result.provider)
                                segment_count += 1
                                if first_segment_ms is None:
                                    first_segment_ms = round((time.time() - turn.created) * 1000, 1)
                                emit("assistant.audio_segment", {
                                    "index": index,
                                    "url": "/api/turn/%s/audio/%d" % (turn.id, index),
                                })
                            if segment_count:
                                tts_stage.done(True, "provider=%s segments=%d" % (name, segment_count))
                            else:
                                tts_stage.done(False, "no segments generated")
                        else:
                            result = await provider.synthesize(
                                speech_text(reply), voice=voice, turn=turn)
                            if not turn.is_cancelled:
                                _cache_audio(turn.id, result.audio, result.content_type,
                                             result.provider)
                                audio_url = "/api/turn/%s/audio" % turn.id
                            tts_stage.done(True, "provider=%s %.1fs"
                                           % (name, result.synthesis_s))
                finally:
                    gate.release()
    except ProviderNotConfigured as e:
        tts_stage.done(False, str(e))
    except (ProviderUnavailable, ProviderError) as e:
        tts_stage.done(False, str(e))

    if turn.is_cancelled:
        turns.finish(turn.id, "cancelled")
        return JSONResponse({"turn_id": turn.id, "cancelled": True})

    if audio_url is None and not segment_count:
        log_turn.warning("voice synthesis unavailable; no browser fallback", extra={"turn_id": turn.id})
        emit("assistant.error", {"message": "Qwen voice generation unavailable; check gateway TTS logs", "turn_id": turn.id})

    if segment_count and not turn.is_cancelled:
        emit("assistant.audio_segments_done", {"count": segment_count})
    emit("assistant.state_changed", {"state": "speaking" if (audio_url or segment_count) else "idle"})
    if audio_url:
        emit("assistant.audio_started", {
            "source": "speech", "url": audio_url,
            "provider": _AUDIO_CACHE[turn.id][2],
        })

    # Keep progressive turns active until browser confirms final playback.
    if not segment_count:
        turns.finish(turn.id, "done")
    total_ms = round((time.time() - turn.created) * 1000, 1)
    from ..log import log
    log(log_turn, "info", "turn complete", turn_id=turn.id, device_id=device_id,
        total_ms=total_ms, first_segment_ms=first_segment_ms, timings=turn.timings())
    return JSONResponse({
        "turn_id": turn.id,
        "transcript": user_text,
        "response": reply,
        "audio_url": audio_url,
        "progressive_audio": bool(segment_count),
        "segment_count": segment_count,
        "first_segment_ms": first_segment_ms,
        "timings": turn.timings() + [{"stage": "total", "ms": total_ms, "ok": True, "detail": ""}],
    })


@router.get("/{turn_id}/audio")
async def turn_audio(turn_id: str, request: Request):
    """Serve synthesized audio. Token goes in the query string because
    <audio> elements cannot send headers."""
    from ..auth import check_token
    device_id = request.query_params.get("device", "")
    token = request.query_params.get("token")
    if get_settings().auth_enabled and not check_token(device_id, token):
        raise http_error(401, "unauthorized", "invalid device token")
    cached = _AUDIO_CACHE.get(turn_id)
    if cached is None:
        raise http_error(404, "no_audio", "turn audio not available")
    audio, ctype, provider, _ = cached
    return Response(content=audio, media_type=ctype,
                    headers={"X-Tts-Provider": provider})


@router.get("/{turn_id}/audio/{index}")
async def turn_audio_segment(turn_id: str, index: int, request: Request):
    from ..auth import check_token
    device_id = request.query_params.get("device", "")
    token = request.query_params.get("token")
    if get_settings().auth_enabled and not check_token(device_id, token):
        raise http_error(401, "unauthorized", "invalid device token")
    if index < 0 or index >= 256:
        raise http_error(404, "no_audio", "segment not available")
    cached = _AUDIO_CACHE.get("%s_segment_%d" % (turn_id, index))
    if cached is None:
        raise http_error(404, "no_audio", "segment not available")
    audio, ctype, provider, _ = cached
    return Response(content=audio, media_type=ctype,
                    headers={"X-Tts-Provider": provider})


@router.post("/{turn_id}/cancel")
async def cancel_turn(turn_id: str, device=Depends(require_device)):
    get_turns().cancel(turn_id)
    return {"turn_id": turn_id, "cancelled": True}
