"""Conversational backend: OpenAI-compatible chat completions.

This is the default LLM adapter because every local inference stack we are
likely to meet (vLLM, llama.cpp server, TGI, TensorFold-based servers) can
speak or front this contract. The endpoint/model/key are CONFIG, not code:

    LLM_BASE_URL = http://<host>:8888/v1      (verified by discovery script)
    LLM_MODEL    = <exact model id from GET /models>

Startup health uses a harmless read-only `GET {base}/models` — never a
generation request — per the "no disruptive probing" rule.

Streaming is SSE (stream=true) with cancellation between chunks; the full
non-streaming path is the fallback when the server rejects `stream`.
"""
from __future__ import annotations

import json
import os
from typing import AsyncIterator, List, Optional

import httpx

from .base import LLMProvider, LlmChunk, ProviderError, ProviderUnavailable


class OpenAICompatLLM(LLMProvider):
    def __init__(self, base_url: str, model: str, api_key: str = "",
                 timeout_s: float = 120.0, system_prompt: str = "",
                 reasoning_effort: str = ""):
        if not base_url or not model:
            raise ProviderNotConfigured("LLM_BASE_URL and LLM_MODEL are required")
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.api_key = api_key
        self.timeout_s = timeout_s
        self.system_prompt = system_prompt
        # e.g. GLM-5.3-Flash: "low" | "high" | "max" ("" = server default)
        self.reasoning_effort = reasoning_effort
        self._models_cache: Optional[list] = None

    def _headers(self) -> dict:
        h = {"Content-Type": "application/json"}
        if self.api_key:
            h["Authorization"] = "Bearer " + self.api_key
        return h

    async def healthy(self) -> bool:
        """Read-only capability probe. Also caches the model list so the
        discovery report can compare LLM_MODEL against reality."""
        try:
            async with httpx.AsyncClient(timeout=5.0) as c:
                r = await c.get(self.base_url + "/models", headers=self._headers())
                if r.status_code == 200:
                    body = r.json()
                    data = body.get("data", body if isinstance(body, list) else [])
                    self._models_cache = [m.get("id") for m in data if isinstance(m, dict)]
                    return True
        except (httpx.HTTPError, ValueError):
            pass
        return False

    def models_seen(self) -> Optional[list]:
        return self._models_cache

    def _body(self, messages: List[dict], stream: bool, turn=None) -> dict:
        body = {
            "model": self.model,
            "messages": messages,
            "stream": stream,
            "temperature": 0.7,
            "max_tokens": max(32, int(os.environ.get("VOICE_MAX_TOKENS", "256")))
                          if turn is not None and getattr(turn, "source", "") == "voice"
                          else 1024,
        }
        if self.reasoning_effort:
            body["reasoning_effort"] = self.reasoning_effort
        return body

    async def stream(self, messages: List[dict], turn) -> AsyncIterator[LlmChunk]:
        if turn is not None and turn.is_cancelled:
            return
        body = self._body(messages, True, turn)
        url = self.base_url + "/chat/completions"
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(self.timeout_s, connect=10.0)) as c:
                async with c.stream("POST", url, json=body, headers=self._headers()) as r:
                    if r.status_code == 400 and "stream" in (r.headers.get("body", "") or ""):
                        # some servers reject stream; caller falls back below
                        raise ProviderUnavailable("server rejected stream")
                    if r.status_code != 200:
                        text = (await r.aread()).decode("utf-8", "replace")[:200]
                        raise ProviderError("llm %d: %s" % (r.status_code, text))
                    async for line in r.aiter_lines():
                        if turn is not None and turn.is_cancelled:
                            return
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if data == "[DONE]":
                            break
                        try:
                            obj = json.loads(data)
                        except ValueError:
                            continue
                        choices = obj.get("choices") or []
                        if not choices:
                            continue
                        delta = (choices[0].get("delta") or {})
                        piece = delta.get("content") or ""
                        if piece:
                            yield LlmChunk(text=piece)
                    yield LlmChunk(text="", done=True)
        except httpx.TimeoutException as e:
            raise ProviderUnavailable("llm timeout") from e
        except httpx.HTTPError as e:
            raise ProviderUnavailable("llm unreachable: %s" % e) from e

    async def complete(self, messages: List[dict], turn) -> str:
        """Non-streaming convenience (used as fallback + by tests)."""
        body = self._body(messages, False, turn)
        try:
            async with httpx.AsyncClient(timeout=self.timeout_s) as c:
                r = await c.post(self.base_url + "/chat/completions", json=body,
                                 headers=self._headers())
        except httpx.HTTPError as e:
            raise ProviderUnavailable("llm unreachable: %s" % e) from e
        if r.status_code != 200:
            raise ProviderError("llm %d: %s" % (r.status_code, r.text[:200]))
        try:
            return r.json()["choices"][0]["message"]["content"] or ""
        except (ValueError, KeyError, IndexError) as e:
            raise ProviderError("llm response shape unexpected") from e
