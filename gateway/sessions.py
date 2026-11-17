"""Session + device registry and per-session event replay buffers.

Each device owns exactly one active conversation session. Sessions keep:
- bounded conversation history for the LLM (turn-scoped, memory only),
- a bounded envelope ring buffer + monotonic seq for reconnection replay,
- device state (mute, voice profile, connection).

Transcript retention is configurable (settings.transcript_retention):
  memory (default) | none | file
"""
from __future__ import annotations

import json
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Deque, Dict, List, Optional

from .events import Envelope, now_iso, new_id
from .settings import get_settings


@dataclass
class Device:
    device_id: str
    name: str = ""
    room: str = ""
    device_type: str = "browser-tablet"
    connected: bool = False
    muted: bool = False
    voice: str = "default"
    last_seen: float = field(default_factory=time.time)

    def public(self) -> dict:
        return {
            "device_id": self.device_id, "name": self.name or self.device_id,
            "room": self.room, "type": self.device_type,
            "connected": self.connected, "muted": self.muted,
            "voice": self.voice,
        }


@dataclass
class HistoryMessage:
    role: str          # "user" | "assistant"
    text: str
    ts: str = field(default_factory=now_iso)


class Session:
    def __init__(self, session_id: str, device: Device, replay_size: int):
        self.id = session_id
        self.device = device
        self.seq = 0
        self.replay: Deque[Envelope] = deque(maxlen=replay_size)
        self.history: Deque[HistoryMessage] = deque(maxlen=64)
        self.created = time.time()
        # RLock: record() -> next_seq() re-enter; cheap and deadlock-proof
        self._lock = threading.RLock()

    def next_seq(self) -> int:
        with self._lock:
            self.seq += 1
            return self.seq

    def record(self, env: Envelope) -> None:
        env.seq = self.next_seq()
        env.session_id = self.id
        self.replay.append(env)

    def replay_after(self, last_seq: int) -> List[Envelope]:
        return [e for e in self.replay if e.seq > (last_seq or 0)]

    def add_history(self, role: str, text: str) -> None:
        s = get_settings()
        if s.transcript_retention == "none":
            return
        self.history.append(HistoryMessage(role=role, text=text))
        if s.transcript_retention == "file":
            try:
                p = Path(s.transcripts_path)
                p.parent.mkdir(parents=True, exist_ok=True)
                with p.open("a", encoding="utf-8") as f:
                    f.write(json.dumps({
                        "session_id": self.id, "device_id": self.device.device_id,
                        "role": role, "text": text, "ts": now_iso(),
                    }) + "\n")
            except OSError:
                pass

    def llm_messages(self, system_prompt: str = "") -> List[dict]:
        """Bounded history for the conversational backend."""
        msgs: List[dict] = []
        if system_prompt:
            msgs.append({"role": "system", "content": system_prompt})
        for m in list(self.history)[-get_settings().max_history_turns * 2:]:
            msgs.append({"role": m.role, "content": m.text})
        return msgs


class SessionManager:
    def __init__(self) -> None:
        self._devices: Dict[str, Device] = {}
        self._sessions: Dict[str, Session] = {}
        self._by_device: Dict[str, str] = {}
        # RLock: session_for() -> device() re-enter the same lock
        self._lock = threading.RLock()

    # -- devices -------------------------------------------------------
    def device(self, device_id: str, name: str = "", room: str = "",
               device_type: str = "") -> Device:
        with self._lock:
            d = self._devices.get(device_id)
            if d is None:
                d = Device(device_id=device_id, name=name, room=room,
                           device_type=device_type or "browser-tablet")
                self._devices[device_id] = d
            else:
                if name:
                    d.name = name
                if room:
                    d.room = room
                if device_type:
                    d.device_type = device_type
                d.last_seen = time.time()
            return d

    def get_device(self, device_id: str) -> Optional[Device]:
        return self._devices.get(device_id)

    def list_devices(self) -> List[dict]:
        return [d.public() for d in self._devices.values()]

    # -- sessions ------------------------------------------------------
    def session_for(self, device_id: str, name: str = "", room: str = "",
                    device_type: str = "") -> Session:
        with self._lock:
            d = self.device(device_id, name, room, device_type)
            sid = self._by_device.get(device_id)
            sess = self._sessions.get(sid) if sid else None
            if sess is None:
                sess = Session(new_id("sess"), d, get_settings().replay_buffer_size)
                self._sessions[sess.id] = sess
                self._by_device[device_id] = sess.id
            d.last_seen = time.time()
            return sess

    def get_session(self, session_id: str) -> Optional[Session]:
        return self._sessions.get(session_id)

    def session_id_for_device(self, device_id: str) -> Optional[str]:
        return self._by_device.get(device_id)

    def set_connected(self, device_id: str, connected: bool) -> Optional[Device]:
        d = self.get_device(device_id)
        if d is not None:
            d.connected = connected
            d.last_seen = time.time()
        return d

    def set_muted(self, device_id: str, muted: bool) -> Optional[Device]:
        d = self.get_device(device_id)
        if d is not None:
            d.muted = muted
        return d

    def reset_session(self, device_id: str) -> Optional[Session]:
        """Drop conversation history (not the device binding)."""
        sid = self._by_device.get(device_id)
        sess = self._sessions.get(sid) if sid else None
        if sess is not None:
            sess.history.clear()
        return sess


_manager: Optional[SessionManager] = None


def get_sessions() -> SessionManager:
    global _manager
    if _manager is None:
        _manager = SessionManager()
    return _manager


def reset_sessions() -> None:
    global _manager
    _manager = None
