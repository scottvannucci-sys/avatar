"""Central event schema for the voice gateway.

The wire contract is ONE envelope type in both directions:

    {
      "id": "evt_<ulid>",          # stable event identifier
      "seq": 42,                    # per-session monotonic counter
      "ts": "2026-11-17T17:05:00.123Z",
      "event": "assistant.transcript",
      "device_id": "fire-hd10-office",
      "session_id": "sess_...",
      "turn_id": "turn_...",        # optional, present for turn-scoped events
      "payload": { ... }            # event-specific
    }

Server -> client: assistant.* / agent.* events.
Client  -> server: control frames (hello / ping / cancel / hint) — NOT
arbitrary binary. Audio never flows through the event socket; it goes via
HTTP POST /api/turn with a turn id, per the framing rule in the plan.
"""
from __future__ import annotations

import secrets
import time
from typing import Any, Dict, Optional

from pydantic import BaseModel, Field, field_validator

# Canonical event names (superset of the v0.1 frontend contract).
ASSISTANT_EVENTS = (
    "assistant.connected",
    "assistant.disconnected",
    "assistant.state_changed",
    "assistant.transcript",
    "assistant.response",
    "assistant.audio_started",
    "assistant.audio_segment",
    "assistant.audio_segments_done",
    "assistant.audio_level",
    "assistant.audio_finished",
    "assistant.error",
)
AGENT_EVENTS = (
    "agent.task_started",
    "agent.task_progress",
    "agent.task_completed",
    "agent.task_failed",
)
ALL_EVENTS = ASSISTANT_EVENTS + AGENT_EVENTS

CLIENT_CONTROL = ("hello", "ping", "cancel_turn", "hint")


def now_iso() -> str:
    t = time.time()
    ms = int((t % 1) * 1000)
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + ".%03dZ" % ms


def new_id(prefix: str) -> str:
    return "%s_%s" % (prefix, secrets.token_hex(6))


class Envelope(BaseModel):
    id: str = Field(default_factory=lambda: new_id("evt"))
    seq: int = 0
    ts: str = Field(default_factory=now_iso)
    event: str
    device_id: str
    session_id: Optional[str] = None
    turn_id: Optional[str] = None
    payload: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("event")
    @classmethod
    def _known_event(cls, v: str) -> str:
        if v not in ALL_EVENTS:
            raise ValueError("unknown event: %s" % v)
        return v

    def client_view(self) -> dict:
        return self.model_dump()

    def public_view(self) -> dict:
        """Envelope as persisted/logged: payloads already contain no audio
        or credentials by construction; this strips nothing extra today but
        is the single choke point if that changes."""
        return self.model_dump()


class ClientFrame(BaseModel):
    """Client -> server control frame."""
    type: str
    token: Optional[str] = None
    device_id: Optional[str] = None
    last_seq: Optional[int] = None          # replay request after reconnect
    turn_id: Optional[str] = None           # for cancel_turn
    hint: Optional[Dict[str, Any]] = None   # e.g. {"muted": true}

    @field_validator("type")
    @classmethod
    def _known_type(cls, v: str) -> str:
        if v not in CLIENT_CONTROL:
            raise ValueError("unknown control frame type: %s" % v)
        return v


def envelope(event: str, device_id: str, payload: Dict[str, Any],
             session_id: Optional[str] = None, turn_id: Optional[str] = None,
             seq: int = 0) -> Envelope:
    return Envelope(
        event=event,
        device_id=device_id,
        session_id=session_id,
        turn_id=turn_id,
        payload=payload,
        seq=seq,
    )
