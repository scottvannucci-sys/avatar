"""Device authentication and access control.

- Tokens map device_id -> shared secret. Constant-time comparison.
- HTTP: Authorization: Bearer <token>.
- WebSocket: ?token=<token> query param (browsers cannot set WS headers)
  plus Origin checking against ALLOWED_ORIGINS when configured.
- Dev mode (no tokens configured): auth is disabled with a loud warning;
  REQUIRE_AUTH=true forces it on regardless.
"""
from __future__ import annotations

import hmac
import ipaddress
from typing import Optional, Tuple

from fastapi import HTTPException, Request, WebSocket, status

from .settings import get_settings


class AuthError(HTTPException):
    def __init__(self, detail: str = "invalid or missing device token"):
        super().__init__(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)


def _token_for(device_id: str) -> Optional[str]:
    return get_settings().tokens.get(device_id)


def check_token(device_id: str, token: Optional[str]) -> bool:
    s = get_settings()
    if not s.auth_enabled:
        return True
    expected = _token_for(device_id)
    if expected is None:
        return False                       # unknown device
    if not token:
        return False
    return hmac.compare_digest(expected, token)


def require_device(request: Request) -> Tuple[str, Optional[str]]:
    """FastAPI dependency: extract + verify device identity from a request.
    With auth disabled (dev mode), a missing device id maps to 'anonymous'
    so local curl/browser experiments just work."""
    device_id = request.headers.get("X-Device-Id", "") or request.query_params.get("device", "")
    token = None
    authz = request.headers.get("Authorization", "")
    if authz.lower().startswith("bearer "):
        token = authz[7:].strip()
    if not token:
        token = request.query_params.get("token") or None
    if not device_id:
        if not get_settings().auth_enabled:
            return "anonymous", None
        raise AuthError("missing device id")
    if not check_token(device_id, token):
        raise AuthError()
    return device_id, token


def origin_allowed(origin: Optional[str]) -> bool:
    allowed = get_settings().allowed_origins
    if not allowed:
        return True                        # dev mode; set ALLOWED_ORIGINS in prod
    if not origin:
        return False                       # non-browser clients must send Origin
    return origin.rstrip("/") in allowed


def ws_reject_reason(ws: WebSocket) -> Optional[str]:
    """Returns a human-readable rejection reason for a websocket handshake,
    or None if it would pass. Used to make 403s diagnosable in logs."""
    device_id = ws.query_params.get("device", "")
    token = ws.query_params.get("token") or None
    origin = ws.headers.get("origin")
    if not device_id:
        return "missing device id (?device=)"
    if not origin_allowed(origin):
        return ("origin not allowed: %r (set ALLOWED_ORIGINS to the exact "
                "scheme+host+port the browser uses)" % (origin or "<none sent>"))
    if not check_token(device_id, token):
        if not get_settings().tokens.get(device_id):
            return "unknown device id %r (not in AUTH_TOKENS)" % device_id
        return "missing or invalid token for %r" % device_id
    return None


def ws_identity(ws: WebSocket) -> Tuple[str, Optional[str]]:
    """Verify a websocket handshake. Raises AuthError -> closed by caller."""
    device_id = ws.query_params.get("device", "")
    token = ws.query_params.get("token") or None
    origin = ws.headers.get("origin")
    if not device_id:
        raise AuthError("missing device id")
    if not origin_allowed(origin):
        raise AuthError("origin not allowed")
    if not check_token(device_id, token):
        raise AuthError()
    return device_id, token


def is_local_request(request: Request) -> bool:
    """Loopback check for admin-ish endpoints (diagnostics)."""
    host = request.client.host if request.client else ""
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False
