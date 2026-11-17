"""ULA agent adapter — deliberately conservative.

ULA is the user's existing orchestration harness with its own memory, tool
governance and agent routing. The contract is NOT assumed: until the
on-server discovery pass verifies real endpoints (INTEGRATION_PLAN.md),
this provider reports NotConfigured and the gateway simply never emits
agent.task_* events. NO fake endpoints are provided.

When the real API is verified, implement `_discover_capabilities` against
the documented ULA entry points and map them onto run_task(). The verified
fields should be added to Settings (ULA_BASE_URL, ULA_API_KEY already
exist) and nothing above this layer changes.
"""
from __future__ import annotations

from typing import Optional

import httpx

from .base import AgentProvider, ProviderNotConfigured, ProviderUnavailable
from ..turns import Turn


class ULAAgent(AgentProvider):
    def __init__(self, base_url: str = "", api_key: str = "", timeout_s: float = 300.0):
        self.base_url = (base_url or "").rstrip("/")
        self.api_key = api_key
        self.timeout_s = timeout_s
        self._capabilities: Optional[dict] = None

    def _configured(self) -> bool:
        return bool(self.base_url)

    async def healthy(self) -> bool:
        if not self._configured():
            return False
        try:
            async with httpx.AsyncClient(timeout=3.0) as c:
                r = await c.get(self.base_url + "/healthz")
                return r.status_code == 200
        except httpx.HTTPError:
            return False

    async def run_task(self, instruction: str, session_id: str, turn: Turn) -> dict:
        if not self._configured():
            raise ProviderNotConfigured(
                "ULA integration not verified yet — set ULA_BASE_URL after the "
                "on-server discovery pass (see INTEGRATION_PLAN.md)")
        raise ProviderUnavailable(
            "ULA task contract pending verification; do not fake it")
