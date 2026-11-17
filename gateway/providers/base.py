"""Provider interfaces.

Every backend capability is an abstract interface + async implementation.
Providers are constructed from Settings by the Registry and can be swapped
independently; tests inject fakes. Nothing here knows about FastAPI.

Failure model:
- ProviderNotConfigured: env/config missing -> router returns 501-style
  structured error, frontend falls back (e.g. browser TTS),
- ProviderUnavailable: configured but unhealthy/timeout -> try next in chain,
- ProviderError: hard failure (bad audio, upstream 4xx).
"""
from __future__ import annotations

import abc
from dataclasses import dataclass, field
from typing import AsyncIterator, Dict, List, Optional


class ProviderNotConfigured(Exception):
    pass


class ProviderUnavailable(Exception):
    pass


class ProviderError(Exception):
    pass


@dataclass
class Transcript:
    text: str
    language: str = "en"
    duration_s: float = 0.0
    model: str = ""
    segments: List[dict] = field(default_factory=list)   # optional timestamps

    @property
    def is_empty(self) -> bool:
        return not self.text.strip()


@dataclass
class TtsResult:
    audio: bytes
    content_type: str          # e.g. audio/wav, audio/mpeg
    provider: str
    voice: str = "default"
    duration_s: float = 0.0    # when known
    synthesis_s: float = 0.0   # wall clock cost
    cached: bool = False


@dataclass
class LlmChunk:
    text: str                  # delta text
    done: bool = False


class STTProvider(abc.ABC):
    """Speech-to-text. Input: raw uploaded bytes + content type."""

    name = "stt"

    @abc.abstractmethod
    async def transcribe(self, audio: bytes, content_type: str,
                         language: str = "en") -> Transcript: ...

    @abc.abstractmethod
    async def healthy(self) -> bool: ...


class TTSProvider(abc.ABC):
    """Text-to-speech. Implementations must be safe to call concurrently."""

    name = "tts"

    @abc.abstractmethod
    async def synthesize(self, text: str, voice: str = "default",
                         turn_id: Optional[str] = None) -> TtsResult: ...

    @abc.abstractmethod
    async def healthy(self) -> bool: ...

    async def cancel(self, turn_id: str) -> None:   # optional
        return None


class LLMProvider(abc.ABC):
    """Conversational backend. Streams LlmChunk deltas; must honor
    cancellation between chunks. `messages` is OpenAI-style chat format —
    the one contract every local inference server we target can speak or
    front with a shim."""

    name = "llm"

    @abc.abstractmethod
    def stream(self, messages: List[dict], turn) -> AsyncIterator[LlmChunk]: ...

    @abc.abstractmethod
    async def healthy(self) -> bool: ...


class AgentProvider(abc.ABC):
    """Agent/tool execution (ULA). The gateway does not invent endpoints:
    when unconfigured, callers receive ProviderNotConfigured and agent task
    events simply never fire."""

    name = "agent"

    @abc.abstractmethod
    async def run_task(self, instruction: str, session_id: str, turn) -> dict: ...

    @abc.abstractmethod
    async def healthy(self) -> bool: ...
