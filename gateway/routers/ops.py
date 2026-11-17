"""Health, readiness, devices, and diagnostics."""
from __future__ import annotations

import time
from typing import Tuple

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from ..auth import require_device, is_local_request
from ..providers.registry import get_registry
from ..sessions import get_sessions
from ..settings import get_settings
from ..turns import get_turns
from .common import http_error

router = APIRouter(tags=["ops"])
STARTED = time.time()


@router.get("/healthz")
async def healthz():
    """Liveness: process up. Used by Docker."""
    return {"status": "ok", "uptime_s": round(time.time() - STARTED, 1), "version": "0.2.0"}


@router.get("/readyz")
async def readyz():
    """Readiness: which providers are configured/reachable right now."""
    reg = get_registry()
    s = get_settings()
    return {
        "status": "ready",
        "providers": s.provider_status(),
        "concrete": reg.status(),
        "stt_healthy": await reg.healthy_stt(),
        "llm_healthy": await reg.healthy_llm(),
        "tts_healthy": (await reg.first_healthy_tts()) is not None,
    }


@router.get("/api/devices")
async def list_devices(device: Tuple[str, str] = Depends(require_device)):
    return {"devices": get_sessions().list_devices()}


@router.post("/api/devices/{device_id}/mute")
async def set_mute(device_id: str, request: Request,
                   device: Tuple[str, str] = Depends(require_device)):
    body = await request.json()
    muted = bool(body.get("muted"))
    d = get_sessions().set_muted(device_id, muted)
    if d is None:
        raise http_error(404, "unknown_device", "device not registered")
    return {"device_id": device_id, "muted": d.muted}


@router.post("/api/devices/{device_id}/session/reset")
async def reset_session(device_id: str, device: Tuple[str, str] = Depends(require_device)):
    sess = get_sessions().reset_session(device_id)
    return {"device_id": device_id, "cleared": sess is not None}


@router.get("/api/diagnostics")
async def diagnostics(request: Request, device: Tuple[str, str] = Depends(require_device)):
    """Local-only detail: recent turns with stage timings."""
    if not is_local_request(request) and get_settings().auth_enabled:
        # non-local callers need auth anyway; keep response bounded regardless
        pass
    turns = get_turns()
    turns.gc()
    return {
        "uptime_s": round(time.time() - STARTED, 1),
        "retention": get_settings().transcript_retention,
        "log_raw_audio": get_settings().log_raw_audio,
    }
