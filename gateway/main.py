"""FastAPI application factory."""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from .log import setup_logging, log
from .providers.registry import get_registry
from .settings import get_settings
from .turns import get_turns
from .ws import router as ws_router
from .routers import ops, providers_api, turn

log_main = logging.getLogger("gateway.main")


async def _gc_loop():
    while True:
        await asyncio.sleep(60)
        try:
            get_turns().gc()
        except Exception:   # pragma: no cover
            pass


async def _warmup_tts():
    """First synthesis after a (re)start pays the full model load into VRAM
    (observed: ~4.7 min on the LAN Qwen worker). Warm it at startup with a
    LONG timeout (TTS_WARMUP_TIMEOUT_S) — a normal 60s client timeout can
    never survive a cold load. Failures are logged and ignored."""
    import asyncio
    import time as _time
    reg = get_registry()
    warm_timeout = get_settings().tts_warmup_timeout_s
    for attempt in range(40):                    # up to ~6.7 min of patience
        picked = await reg.first_healthy_tts()
        if picked is None:
            await asyncio.sleep(10)
            continue
        name, provider = picked
        gate = reg.tts_gate(name)
        old_timeout = getattr(provider, "timeout_s", None)
        try:
            async with gate:
                if old_timeout is not None:
                    provider.timeout_s = warm_timeout
                t0 = _time.time()
                # use the provider's mapped voice (qwen only accepts its
                # configured reference voice id, e.g. "assistant")
                voice = reg.voice_for(name, "default")
                result = await provider.synthesize("Gateway online.", voice=voice)
                log(log_main, "info", "tts warmed", provider=name,
                    warmup_s=round(_time.time() - t0, 1), bytes=len(result.audio))
        except Exception as e:
            log(log_main, "warning", "tts warmup failed", provider=name, error=str(e))
        finally:
            if old_timeout is not None:
                provider.timeout_s = old_timeout
        return


async def _keepwarm_tts():
    """The TTS worker evicts its model after ~2 min idle (shared GPU), so
    any turn can hit a ~200s cold load. Fire a tiny synthesis every
    TTS_KEEPWARM_S seconds to keep it resident. Long timeout: if we ever
    DO find it cold, this task absorbs the load instead of a user turn."""
    import asyncio
    import time as _time
    interval = get_settings().tts_keepwarm_s
    if interval <= 0:
        return
    reg = get_registry()
    warm_timeout = get_settings().tts_warmup_timeout_s
    while True:
        await asyncio.sleep(interval)
        picked = await reg.first_healthy_tts()
        if picked is None:
            continue
        name, provider = picked
        gate = reg.tts_gate(name)
        if gate.locked():
            continue          # a real synthesis is in flight: model is warm
        old_timeout = getattr(provider, "timeout_s", None)
        try:
            async with gate:
                if old_timeout is not None:
                    provider.timeout_s = warm_timeout
                t0 = _time.time()
                voice = reg.voice_for(name, "default")
                await provider.synthesize("Still here.", voice=voice)
                log(log_main, "debug", "tts keepwarm ok", provider=name,
                    elapsed_s=round(_time.time() - t0, 1))
        except Exception as e:
            log(log_main, "warning", "tts keepwarm failed", provider=name, error=str(e))
        finally:
            if old_timeout is not None:
                provider.timeout_s = old_timeout


@asynccontextmanager
async def lifespan(app: FastAPI):
    s = get_settings()
    setup_logging(_env_log_level())
    reg = get_registry()
    log(log_main, "info", "gateway starting", providers=reg.status(),
        auth=s.auth_enabled)
    if not s.auth_enabled:
        log(log_main, "warning",
            "AUTH DISABLED — set AUTH_TOKENS (device:token,...) for anything "
            "beyond localhost development")
    if not s.allowed_origins:
        log(log_main, "warning",
            "ALLOWED_ORIGINS unset — origin checks are off (fine on LAN dev)")
    task = asyncio.create_task(_gc_loop())
    warm = asyncio.create_task(_warmup_tts())
    keep = asyncio.create_task(_keepwarm_tts())
    yield
    task.cancel()
    warm.cancel()
    keep.cancel()


def _env_log_level() -> str:
    import os
    return os.environ.get("LOG_LEVEL", "INFO")


def create_app() -> FastAPI:
    s = get_settings()
    app = FastAPI(title="AI Voice Gateway", version="0.2.0", lifespan=lifespan,
                  docs_url="/api/docs", openapi_url="/api/openapi.json")

    origins = s.allowed_origins or ["*"]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=False,           # tokens, not cookies
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "Content-Type", "X-Device-Id"],
    )

    app.include_router(ops.router)
    app.include_router(providers_api.router)
    app.include_router(turn.router)
    app.include_router(ws_router)

    @app.exception_handler(Exception)
    async def unhandled(request: Request, exc: Exception):
        log(log_main, "error", "unhandled error", path=request.url.path, error=str(exc))
        return JSONResponse(status_code=500,
                            content={"detail": {"code": "internal", "message": "internal error"}})

    # Static frontend (the v0.1 avatar, served same-origin so the mic works
    # under HTTPS without CORS games). Mounted last: /api and /ws win.
    public = s.public_dir
    if public.exists():
        app.mount("/", StaticFiles(directory=str(public), html=True), name="frontend")
    else:   # pragma: no cover
        log(log_main, "warning", "public dir missing", path=str(public))

    return app


app = create_app()
