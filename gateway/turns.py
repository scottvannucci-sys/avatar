"""Turn lifecycle + cancellation.

A turn is one user request (voice or text) and everything derived from it
(transcript, LLM call, TTS synthesis). Rules the rest of the code depends on:

- turn ids are globally unique; every event that belongs to a turn carries
  its turn_id so the client can drop stale playback,
- cancellation is cooperative: providers poll `turn.cancelled` between
  stages; HTTP fan-out passes abort signals,
- a NEW turn from the same device auto-cancels the device's active turn,
  which is what makes "press TALK while it is speaking" behave.
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Dict, List, Optional

from .events import new_id


@dataclass
class StageTiming:
    name: str
    started: float
    finished: float = 0.0
    ok: bool = False
    detail: str = ""

    def done(self, ok: bool = True, detail: str = "") -> None:
        self.finished = time.time()
        self.ok = ok
        self.detail = detail

    @property
    def ms(self) -> float:
        return round((self.finished - self.started) * 1000, 1) if self.finished else -1.0


@dataclass
class Turn:
    id: str
    device_id: str
    session_id: str
    source: str = "voice"                     # voice | text
    created: float = field(default_factory=time.time)
    cancelled: threading.Event = field(default_factory=threading.Event)
    stages: List[StageTiming] = field(default_factory=list)
    state: str = "active"                     # active | done | cancelled | failed

    def stage(self, name: str) -> StageTiming:
        st = StageTiming(name=name, started=time.time())
        self.stages.append(st)
        return st

    def cancel(self) -> None:
        self.cancelled.set()
        if self.state == "active":
            self.state = "cancelled"

    @property
    def is_cancelled(self) -> bool:
        return self.cancelled.is_set()

    def timings(self) -> List[dict]:
        return [
            {"stage": s.name, "ms": s.ms, "ok": s.ok, "detail": s.detail}
            for s in self.stages if s.finished
        ]


class TurnManager:
    def __init__(self) -> None:
        self._turns: Dict[str, Turn] = {}
        self._active_by_device: Dict[str, str] = {}
        self._lock = threading.Lock()

    def create(self, device_id: str, session_id: str, source: str = "voice") -> Turn:
        turn = Turn(id=new_id("turn"), device_id=device_id,
                    session_id=session_id, source=source)
        with self._lock:
            prev = self._active_by_device.get(device_id)
            if prev is not None:
                old = self._turns.get(prev)
                if old is not None and old.state == "active":
                    old.cancel()
            self._turns[turn.id] = turn
            self._active_by_device[device_id] = turn.id
        return turn

    def get(self, turn_id: str) -> Optional[Turn]:
        return self._turns.get(turn_id)

    def cancel(self, turn_id: str) -> bool:
        t = self._turns.get(turn_id)
        if t is None or t.state != "active":
            return False
        t.cancel()
        return True

    def finish(self, turn_id: str, state: str = "done") -> None:
        t = self._turns.get(turn_id)
        if t is not None:
            t.state = state if not t.is_cancelled else "cancelled"

    def active_for(self, device_id: str) -> Optional[Turn]:
        tid = self._active_by_device.get(device_id)
        if not tid:
            return None
        t = self._turns.get(tid)
        return t if t is not None and t.state == "active" else None

    def gc(self, max_age_s: float = 3600) -> int:
        """Drop finished turns older than max_age; called opportunistically."""
        now = time.time()
        dropped = 0
        with self._lock:
            for tid in list(self._turns.keys()):
                t = self._turns[tid]
                if t.state != "active" and now - t.created > max_age_s:
                    del self._turns[tid]
                    if self._active_by_device.get(t.device_id) == tid:
                        del self._active_by_device[t.device_id]
                    dropped += 1
        return dropped


_manager: Optional[TurnManager] = None


def get_turns() -> TurnManager:
    global _manager
    if _manager is None:
        _manager = TurnManager()
    return _manager


def reset_turns() -> None:
    global _manager
    _manager = None
