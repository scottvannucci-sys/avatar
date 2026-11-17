"""WebSocket connection hub: live connections per session + event emission.

`emit()` is the ONLY way application code publishes events. It:
1. builds an Envelope (validated against the central schema),
2. assigns the session's next seq and stores it in the replay buffer,
3. fans out to every live socket for that session (dropping dead ones),
4. logs a compact structured line (never payloads containing audio).
"""
from __future__ import annotations

import asyncio
import logging
from typing import Dict, List, Optional, Set

from .events import Envelope, envelope as make_envelope
from .log import log
from .sessions import Session

log_ws = logging.getLogger("gateway.ws")


class Hub:
    def __init__(self) -> None:
        self._conns: Dict[str, Set] = {}      # session_id -> set[WebSocket]
        self._loop: Optional[asyncio.AbstractEventLoop] = None

    def remember_loop(self) -> None:
        self._loop = asyncio.get_running_loop()

    def register(self, session_id: str, ws) -> None:
        self._conns.setdefault(session_id, set()).add(ws)

    def unregister(self, session_id: str, ws) -> None:
        conns = self._conns.get(session_id)
        if conns is not None:
            conns.discard(ws)
            if not conns:
                self._conns.pop(session_id, None)

    def live_sockets(self, session_id: str) -> List:
        return list(self._conns.get(session_id, ()))

    # ------------------------------------------------------------------
    def emit(self, session: Session, event: str, payload: dict,
             turn_id: Optional[str] = None) -> Optional[Envelope]:
        env = make_envelope(event=event, device_id=session.device.device_id,
                            payload=payload, session_id=session.id,
                            turn_id=turn_id)
        session.record(env)
        self.broadcast(session.id, env)
        log(log_ws, "debug", "event", event=event, seq=env.seq,
            session_id=session.id, device_id=session.device.device_id,
            turn_id=turn_id)
        return env

    def broadcast(self, session_id: str, env: Envelope) -> None:
        """Send an already-sequenced envelope (also used for replay)."""
        data = env.client_view()
        for ws in self.live_sockets(session_id):
            try:
                if self._loop is not None and self._loop.is_running():
                    asyncio.run_coroutine_threadsafe(self._send(ws, data), self._loop)
                else:
                    asyncio.ensure_future(self._send(ws, data))
            except Exception:   # never let one dead socket break emit
                self.unregister(session_id, ws)

    @staticmethod
    async def _send(ws, data: dict) -> None:
        try:
            await ws.send_json(data)
        except Exception:
            pass


hub = Hub()
