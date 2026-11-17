"""Small shared helpers for routers: rate limiting + structured errors."""
from __future__ import annotations

import time
from typing import Dict, Tuple

from fastapi import HTTPException

from ..settings import get_settings


class RateLimiter:
    """In-memory token bucket, per device."""

    def __init__(self) -> None:
        self._buckets: Dict[str, Tuple[float, float]] = {}   # device -> (tokens, last)

    def allow(self, device_id: str) -> bool:
        cap = float(get_settings().rate_limit_per_min)
        rate = cap / 60.0
        now = time.time()
        tokens, last = self._buckets.get(device_id, (cap, now))
        tokens = min(cap, tokens + (now - last) * rate)
        if tokens < 1.0:
            self._buckets[device_id] = (tokens, now)
            return False
        self._buckets[device_id] = (tokens - 1.0, now)
        return True


limiter = RateLimiter()


def http_error(status_code: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status_code,
                         detail={"code": code, "message": message})
