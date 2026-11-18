"""Provider registry: builds implementations from Settings and exposes
health-checked, preference-ordered access. The only place that knows which
concrete providers exist."""
from __future__ import annotations

import asyncio
import time
from typing import Dict, List, Optional, Tuple

from .base import (AgentProvider, LLMProvider, STTProvider, TTSProvider,
                   ProviderNotConfigured)
from .stt_http import HttpSTT
from .openai_audio import OpenAICompatSTT, OpenAICompatTTS
from .auto import AutoSTT, AutoTTS
from .tts_impl import PiperTTS, WorkerTTS
from .llm_openai import OpenAICompatLLM
from .ula import ULAAgent
from ..settings import Settings, get_settings

# health check caching: don't hammer workers on every request
_HEALTH_TTL_S = 10.0


class Registry:
    def __init__(self, settings: Optional[Settings] = None):
        self.s = settings or get_settings()
        self._health: Dict[str, Tuple[bool, float]] = {}
        self._stt: Optional[STTProvider] = None
        self._tts_chain: List[Tuple[str, TTSProvider]] = []
        self._llm: Optional[LLMProvider] = None
        self._agent: Optional[AgentProvider] = None
        # One synthesis at a time per worker: concurrent generate() calls on
        # the same model instance wedge the worker permanently (observed on
        # the LAN Qwen worker). Turns, warmup and keep-warm all use these.
        self._tts_gates: Dict[str, asyncio.Lock] = {}
        self.build()

    # ------------------------------------------------------------------
    def build(self) -> None:
        s = self.s

        def stt_for(url: str):
            if s.stt_contract == "openai":
                return OpenAICompatSTT(url, s.stt_model)
            if s.stt_contract == "worker":
                return HttpSTT(url)
            return AutoSTT(url, s.stt_model)

        def tts_for(name: str, url: str, contract: str, model: str, language: str = ""):
            if contract == "openai":
                return OpenAICompatTTS(name, url, model, s.tts_timeout_s, language)
            if contract == "worker":
                return WorkerTTS(name, url, s.tts_timeout_s)
            return AutoTTS(name, url, model, s.tts_timeout_s)

        self._stt = stt_for(s.stt_url) if s.stt_url else None

        self._tts_chain = []
        if s.tts_qwen_url:
            self._tts_chain.append(
                ("qwen", tts_for("qwen", s.tts_qwen_url, s.tts_qwen_contract,
                                 s.tts_qwen_model, s.tts_qwen_language)))
            self._qwen_voice = s.tts_qwen_voice or "assistant"
        else:
            self._qwen_voice = "assistant"
        if s.tts_fish_url:
            self._tts_chain.append(
                ("fish", tts_for("fish", s.tts_fish_url, s.tts_fish_contract,
                                 s.tts_fish_model, s.tts_fish_language)))
        for name, _ in self._tts_chain:
            if name not in self._tts_gates:
                self._tts_gates[name] = asyncio.Lock()
        try:
            if s.piper_bin and s.piper_voice:
                self._tts_chain.append(("piper", PiperTTS(s.piper_bin, s.piper_voice)))
        except ProviderNotConfigured:
            pass

        try:
            self._llm = OpenAICompatLLM(
                s.llm_base_url, s.llm_model, s.llm_api_key,
                s.llm_timeout_s, s.llm_system_prompt, s.llm_reasoning_effort,
            ) if (s.llm_base_url and s.llm_model) else None
        except ProviderNotConfigured:
            self._llm = None

        self._agent = ULAAgent(s.ula_base_url, s.ula_api_key) if s.ula_base_url else None

    # ------------------------------------------------------------------
    @property
    def stt(self) -> STTProvider:
        if self._stt is None:
            raise ProviderNotConfigured("STT_URL not configured")
        return self._stt

    @property
    def llm(self) -> LLMProvider:
        if self._llm is None:
            raise ProviderNotConfigured("LLM_BASE_URL/LLM_MODEL not configured")
        return self._llm

    @property
    def agent(self) -> Optional[AgentProvider]:
        return self._agent

    def tts_chain(self) -> List[Tuple[str, TTSProvider]]:
        return list(self._tts_chain)

    # ------------------------------------------------------------------
    async def healthy_stt(self) -> bool:
        return await self._check("stt", self._stt)

    async def healthy_llm(self) -> bool:
        return await self._check("llm", self._llm)

    def voice_for(self, provider_name: str, device_voice: str = "default") -> str:
        """Resolve the voice id actually sent to a provider. The qwen worker
        only accepts its configured reference voice id; 'default' is mapped."""
        if provider_name == "qwen":
            return self._qwen_voice
        return device_voice or "default"

    def tts_gate(self, name: str) -> asyncio.Lock:
        """Per-worker serialization lock for synthesis."""
        if name not in self._tts_gates:
            self._tts_gates[name] = asyncio.Lock()
        return self._tts_gates[name]

    async def first_healthy_tts(self) -> Optional[Tuple[str, TTSProvider]]:
        for name, prov in self._tts_chain:
            if await self._check("tts:" + name, prov):
                return (name, prov)
        return None

    async def _check(self, key: str, provider) -> bool:
        if provider is None:
            return False
        now = time.time()
        cached = self._health.get(key)
        if cached and now - cached[1] < _HEALTH_TTL_S:
            return cached[0]
        ok = False
        try:
            ok = bool(await provider.healthy())
        except Exception:   # never let a health check crash a request
            ok = False
        self._health[key] = (ok, now)
        return ok

    def status(self) -> dict:
        return {
            "stt": type(self._stt).__name__ if self._stt else None,
            "tts_chain": [n for n, _ in self._tts_chain],
            "llm": type(self._llm).__name__ if self._llm else None,
            "agent": type(self._agent).__name__ if self._agent else None,
        }


_registry: Optional[Registry] = None


def get_registry() -> Registry:
    global _registry
    if _registry is None:
        _registry = Registry()
    return _registry


def reset_registry() -> None:
    global _registry
    _registry = None
