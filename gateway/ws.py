"""WebSocket endpoint.

Path: /ws?device=<id>&token=<token>[&name=&room=&type=]

Handshake: auth + origin check (auth.py) -> hello with server state ->
optional replay of events after client's last_seq (duplicate-free
reconnection; the client dedupes by event id anyway).

Client frames (JSON, one per message): hello | ping | cancel_turn | hint.
No binary. No client-published assistant.* events — the server is the only
emitter; clients request state changes via hint frames.
"""
from __future__ import annotations

import logging

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from .auth import ws_identity, ws_reject_reason, AuthError
from .events import ClientFrame
from .hub import hub
from .log import log
from .providers.registry import get_registry
from .sessions import get_sessions
from .turns import get_turns

log_ws = logging.getLogger("gateway.ws")
router = APIRouter()


@router.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    reason = ws_reject_reason(ws)
    if reason is not None:
        log(log_ws, "warning", "ws handshake rejected",
            device_id=ws.query_params.get("device", ""),
            origin=ws.headers.get("origin"), reason=reason)
    try:
        device_id, _tok = ws_identity(ws)
    except AuthError as e:
        await ws.close(code=4401, reason=e.detail)
        return

    sessions = get_sessions()
    turns = get_turns()
    session = sessions.session_for(
        device_id,
        name=ws.query_params.get("name", ""),
        room=ws.query_params.get("room", ""),
        device_type=ws.query_params.get("type", ""),
    )
    await ws.accept()
    hub.remember_loop()
    hub.register(session.id, ws)
    sessions.set_connected(device_id, True)
    log(log_ws, "info", "device connected", device_id=device_id,
        session_id=session.id, origin=ws.headers.get("origin"))

    hub.emit(session, "assistant.connected", {
        "server": "ai-voice-gateway", "version": "0.2.0",
        "providers": get_registry().status(),
    })
    hub.emit(session, "assistant.state_changed", {"state": "idle"})

    try:
        while True:
            raw = await ws.receive_json()
            try:
                frame = ClientFrame(**(raw if isinstance(raw, dict) else {}))
            except Exception:
                await ws.send_json({"error": "bad frame"})
                continue

            if frame.type == "ping":
                await ws.send_json({"type": "pong", "ts": frame.model_dump().get("ts")})
            elif frame.type == "hello":
                if frame.last_seq is not None:
                    missed = session.replay_after(frame.last_seq)
                    for env in missed:
                        if env.event in ("assistant.audio_segment", "assistant.audio_segments_done"):
                            continue  # Never replay transient audio instructions.
                        await ws.send_json(env.client_view())
                    log(log_ws, "info", "replay", device_id=device_id,
                        count=len(missed), after_seq=frame.last_seq)
            elif frame.type == "cancel_turn":
                if frame.turn_id:
                    turns.cancel(frame.turn_id)
                    hub.emit(session, "assistant.audio_finished",
                             {"source": "speech", "cancelled": True},
                             turn_id=frame.turn_id)
            elif frame.type == "hint":
                hint = frame.hint or {}
                if "muted" in hint:
                    sessions.set_muted(device_id, bool(hint["muted"]))
                    hub.emit(session, "assistant.state_changed",
                             {"state": "muted" if hint["muted"] else "idle",
                              "source": "device"})
                if hint.get("audio_finished") or hint.get("playback_finished"):
                    tid = hint.get("turn_id")
                    if tid:
                        turns.finish(tid, "done")
                    hub.emit(session, "assistant.audio_finished",
                             {"source": "speech", "client": True}, turn_id=tid)
    except WebSocketDisconnect:
        pass
    except Exception as e:   # malformed frame or transport error
        log(log_ws, "warning", "ws error", device_id=device_id, error=str(e))
    finally:
        hub.unregister(session.id, ws)
        sessions.set_connected(device_id, False)
        hub.emit(session, "assistant.disconnected", {"reason": "socket closed"})
        log(log_ws, "info", "device disconnected", device_id=device_id)
