"""Voice gateway configuration.

Everything is environment-driven so Docker/.env stays the single source of
truth. Defaults are safe for local development (auth off, no providers) and
every integration point is injected rather than hard-coded.

Verified-fact rule: no endpoint, model name, or credential for the DGX/GLM,
ULA, or TTS runtimes is assumed here — they arrive via env after the
on-server discovery pass (scripts/discover.sh, INTEGRATION_PLAN.md).
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Optional


def _env(name: str, default: str = "") -> str:
    v = os.environ.get(name)
    return v if v not in (None, "") else default


def _env_int(name: str, default: int) -> int:
    try:
        return int(_env(name, str(default)))
    except ValueError:
        return default


def _env_bool(name: str, default: bool) -> bool:
    v = _env(name, "").lower()
    if v in ("1", "true", "yes", "on"):
        return True
    if v in ("0", "false", "no", "off"):
        return False
    return default


@dataclass
class Settings:
    # --- server identity ---
    host: str = field(default_factory=lambda: _env("HOST", "0.0.0.0"))
    port: int = field(default_factory=lambda: _env_int("GATEWAY_PORT", 8090))
    public_dir: Path = field(
        default_factory=lambda: Path(_env("PUBLIC_DIR", str(Path(__file__).resolve().parent.parent / "public")))
    )

    # --- auth ---
    # "device_id:token,device_id:token" or a JSON file mapping id->token.
    # When empty, auth is DISABLED and a loud warning is logged (dev mode).
    auth_tokens_raw: str = field(default_factory=lambda: _env("AUTH_TOKENS", ""))
    auth_tokens_file: Path = field(default_factory=lambda: Path(_env("AUTH_TOKENS_FILE", "")))
    # Comma-separated allowed origins for CORS + WebSocket origin checks.
    # Empty = same-origin only is NOT enforced either (dev mode).
    allowed_origins_raw: str = field(default_factory=lambda: _env("ALLOWED_ORIGINS", ""))
    # Bearer/query token requirement. Auto-on when tokens exist.
    require_auth: Optional[bool] = field(default_factory=lambda: (
        None if _env("REQUIRE_AUTH", "") == "" else _env_bool("REQUIRE_AUTH", True)
    ))

    # --- limits ---
    max_audio_mb: int = field(default_factory=lambda: _env_int("MAX_AUDIO_MB", 10))
    max_audio_seconds: float = field(default_factory=lambda: float(_env_int("MAX_AUDIO_SECONDS", 30)))
    max_history_turns: int = field(default_factory=lambda: _env_int("MAX_HISTORY_TURNS", 16))
    rate_limit_per_min: int = field(default_factory=lambda: _env_int("RATE_LIMIT_PER_MIN", 30))

    # --- providers: STT ---
    stt_url: str = field(default_factory=lambda: _env("STT_URL", ""))            # e.g. http://ai-stt:8100
    # worker | openai | auto (probe /healthz then /models)
    stt_contract: str = field(default_factory=lambda: _env("STT_CONTRACT", "auto"))
    stt_model: str = field(default_factory=lambda: _env("STT_MODEL", ""))
    stt_language: str = field(default_factory=lambda: _env("STT_LANGUAGE", "en"))

    # --- providers: TTS (first healthy wins; order = preference) ---
    tts_qwen_url: str = field(default_factory=lambda: _env("TTS_QWEN_URL", ""))  # e.g. http://ai-tts-qwen:8101
    tts_qwen_contract: str = field(default_factory=lambda: _env("TTS_QWEN_CONTRACT", "auto"))
    tts_qwen_model: str = field(default_factory=lambda: _env("TTS_QWEN_MODEL", ""))
    # The live Qwen3-TTS worker validates voice against its configured
    # reference voices (observed 2026-11-17: "only assistant voice
    # configured" -> voice must be "assistant").
    tts_qwen_voice: str = field(default_factory=lambda: _env("TTS_QWEN_VOICE", "assistant"))
    # The live worker's engine (qwen_tts.generate_voice_clone) rejects ISO
    # codes: it wants 'auto'/'english'/... or the field omitted (observed
    # 2026-11-17). Empty = omit the field entirely (proven-working path).
    tts_qwen_language: str = field(default_factory=lambda: _env("TTS_QWEN_LANGUAGE", ""))
    tts_fish_language: str = field(default_factory=lambda: _env("TTS_FISH_LANGUAGE", ""))
    tts_fish_url: str = field(default_factory=lambda: _env("TTS_FISH_URL", ""))  # optional premium
    tts_fish_contract: str = field(default_factory=lambda: _env("TTS_FISH_CONTRACT", "auto"))
    tts_fish_model: str = field(default_factory=lambda: _env("TTS_FISH_MODEL", ""))
    piper_bin: str = field(default_factory=lambda: _env("PIPER_BIN", ""))        # CPU fallback binary
    piper_voice: str = field(default_factory=lambda: _env("PIPER_VOICE", ""))    # .onnx voice path
    tts_timeout_s: float = field(default_factory=lambda: float(_env_int("TTS_TIMEOUT_S", 90)))
    # Cold model load measured at ~282s on the LAN Qwen worker; the startup
    # warmup needs a client timeout larger than that (normal turns keep
    # tts_timeout_s since a warm worker answers in ~5s).
    tts_warmup_timeout_s: float = field(default_factory=lambda: float(_env_int("TTS_WARMUP_TIMEOUT_S", 420)))
    # The worker EVICTS its model after ~120s idle (shared GPU), re-colding
    # every turn unpredictably. A tiny keep-warm synthesis every N seconds
    # keeps it resident — MUST be shorter than the eviction window.
    # 0 disables.
    tts_keepwarm_s: float = field(default_factory=lambda: float(_env_int("TTS_KEEPWARM_S", 90)))

    # --- providers: LLM (OpenAI-compatible chat completions) ---
    llm_base_url: str = field(default_factory=lambda: _env("LLM_BASE_URL", ""))  # e.g. http://host:8888/v1
    llm_model: str = field(default_factory=lambda: _env("LLM_MODEL", ""))        # verified at discovery
    llm_api_key: str = field(default_factory=lambda: _env("LLM_API_KEY", ""))    # never sent to browser
    llm_timeout_s: float = field(default_factory=lambda: float(_env_int("LLM_TIMEOUT_S", 120)))
    # GLM-5.3-Flash (TensorFold) verified: supports reasoning efforts
    # max/high/low; "low" returns content directly with minimal latency.
    llm_reasoning_effort: str = field(default_factory=lambda: _env("LLM_REASONING_EFFORT", "low"))
    # Voice-first default: unbounded LLM answers (essays, markdown bullets)
    # take minutes to synthesize and time out TTS. Overridable via env.
    llm_system_prompt: str = field(default_factory=lambda: _env(
        "LLM_SYSTEM_PROMPT",
        "You are a local home assistant voice companion. Reply concisely, "
        "conversationally, in one to three short sentences. Plain spoken "
        "prose only: never use markdown, lists, or emoji."))

    # --- providers: ULA (agent orchestration; verified contract required) ---
    ula_base_url: str = field(default_factory=lambda: _env("ULA_BASE_URL", ""))
    ula_api_key: str = field(default_factory=lambda: _env("ULA_API_KEY", ""))

    # --- privacy ---
    # memory: keep transcripts in RAM per session only; none: drop after send;
    # file: append JSONL to transcripts_path (opt-in).
    transcript_retention: str = field(default_factory=lambda: _env("TRANSCRIPT_RETENTION", "memory"))
    transcripts_path: str = field(default_factory=lambda: _env("TRANSCRIPTS_PATH", "data/transcripts.jsonl"))
    log_raw_audio: bool = field(default_factory=lambda: _env_bool("LOG_RAW_AUDIO", False))

    # --- ws ---
    replay_buffer_size: int = field(default_factory=lambda: _env_int("WS_REPLAY_BUFFER", 256))

    # ------------------------------------------------------------------
    @property
    def auth_enabled(self) -> bool:
        if self.require_auth is not None:
            return self.require_auth
        return bool(self.tokens)

    @property
    def tokens(self) -> Dict[str, str]:
        toks: Dict[str, str] = {}
        if self.auth_tokens_raw:
            for part in self.auth_tokens_raw.split(","):
                part = part.strip()
                if not part or ":" not in part:
                    continue
                dev, _, tok = part.partition(":")
                if dev and tok:
                    toks[dev.strip()] = tok.strip()
        if self.auth_tokens_file and Path(self.auth_tokens_file).exists():
            try:
                data = json.loads(Path(self.auth_tokens_file).read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    toks.update({str(k): str(v) for k, v in data.items()})
            except (ValueError, OSError):
                pass
        return toks

    @property
    def allowed_origins(self) -> list:
        if not self.allowed_origins_raw:
            return []
        return [o.strip().rstrip("/") for o in self.allowed_origins_raw.split(",") if o.strip()]

    @property
    def tts_chain(self) -> list:
        """Ordered TTS preference: qwen, fish, piper. Browser TTS is the
        client-side final fallback (no server involvement)."""
        chain = []
        if self.tts_qwen_url:
            chain.append(("qwen", self.tts_qwen_url))
        if self.tts_fish_url:
            chain.append(("fish", self.tts_fish_url))
        if self.piper_bin and self.piper_voice:
            chain.append(("piper", None))
        return chain

    def provider_status(self) -> dict:
        return {
            "stt": {"configured": bool(self.stt_url), "url": self.stt_url or None},
            "tts_chain": [{"name": n, "url": u} for n, u in self.tts_chain],
            "llm": {
                "configured": bool(self.llm_base_url and self.llm_model),
                "base_url": self.llm_base_url or None,
                "model": self.llm_model or None,
            },
            "ula": {"configured": bool(self.ula_base_url), "base_url": self.ula_base_url or None},
            "auth": self.auth_enabled,
        }


_settings: Optional[Settings] = None


def get_settings() -> Settings:
    global _settings
    if _settings is None:
        _settings = Settings()
    return _settings


def reset_settings() -> None:
    """Used by tests to reload env-driven config."""
    global _settings
    _settings = None
