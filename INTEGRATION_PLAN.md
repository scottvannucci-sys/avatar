# Integration Plan — v0.2 voice backend

**Status: written locally, before touching the server.** Everything in
"Verified locally" was executed and tested in this repository. Everything in
"To verify on server" is listed as an explicit unknown — no code assumes an
answer. This file is the contract for the on-server integration session.

## Service boundaries

```
Fire HD 10 (Silk) ──HTTPS──> ai-voice-gateway (FastAPI, :8090)
                                 │        ▲
             ┌───────────────────┤        │ events (WS envelope protocol)
             ▼                   ▼        └──────────────────────────────┐
        ai-stt :8100        ai-tts-qwen :8101      ai-tts-fish :8102 (opt)
        faster-whisper      Qwen3-TTS 1.7B         Fish S2-Pro
             │                   │                       │
             └───────── shared RTX 3090 (VRAM-gated) ──┘
                                 │
        gateway → LLM: OpenAI-compatible chat completions on GLM endpoint
        gateway → ULA: adapter exists, DISABLED until its API is verified
```

- The browser speaks ONLY to the gateway. Provider credentials never leave it.
- Audio rides HTTP POSTs (`/api/turn`, `/api/stt`), never the event socket.
- GPU services are compose profiles — nothing GPU-heavy starts by default.

## Verified locally (in this repo)

| Item | Evidence |
|---|---|
| Gateway: sessions, turns, cancellation, replay, auth, rate limits | 34 pytest tests green |
| WS envelope protocol (schema-validated, seq + dedupe + reconnect) | `tests/test_ws.py` |
| Full browser loop: mic record → upload → transcript → LLM → TTS → playback → IDLE | `scripts/probe-e2e.js` against gateway + worker-contract test doubles (`tests/fake_backends.py`) — real WS, real mic stream, real `<audio>` playback |
| Event contract compatibility with the v0.1 frontend | same envelope names as v0.1 bus; `?mock=1` demo mode still works |
| Frontend recorder: MediaRecorder(webm/opus) + WAV fallback for old Silk | `js/audio.js`, ES5 audited |
| Docker: gateway image + GPU worker images + profiles | Dockerfile.{gateway,stt,tts}, compose build context dry-checked |
| Whisper CT2 conversion tooling (non-destructive) | `workers/stt/convert.py` (layout verification + refuses to touch source) |

## To verify on the server (Phase 1 checklist)

> **UPDATE 2026-11-17 — real endpoints verified and integrated:**
>
> | Service | Verified contract | Status |
> |---|---|---|
> | GLM-5.3-Flash @ `.206:8888/v1` (TensorFold) | OpenAI chat completions; `reasoning_effort:"low"` required for voice latency (default `max` burns the budget on hidden reasoning, empty content); 1M ctx | ✅ working — real turns in ~0.7s |
> | Qwen3-TTS @ `.64:8007` | `POST /v1/audio/speech` (base URL **includes `/v1`**), body `{input, voice}` — `voice:"assistant"` (only configured reference), **omit `language`** (engine wants full names/`auto`, rejects ISO codes), no `response_format` field; health at root `/health`,`/ready` | ✅ working — 6.5s synthesis, 4s speech, browser playback verified |
> | Whisper @ `.64:8006` | `POST /v1/audio/transcriptions` multipart | ✅ **working** — fixed server-side by pinning `av==12.3.0` (faster-whisper 1.2.1 + PyAV 19 removed `metadata_errors`; av 14.x has no binary wheels — 12.3.0 is the verified compatible pin; add it to the image requirements so recreations keep it) |
>
> **END-TO-END RESULT (2026-11-17):** full voice loop verified — spoken WAV →
> transcript (Whisper 0.4–0.6s) → GLM reply (0.9–3.8s) → Qwen speech in the
> assistant reference voice (7–10s) → browser playback → IDLE. Total ~8–12s
> per turn on a warm model.
>
> **Operational notes for the shared GPU worker:**
> - The Qwen worker EVICTS its model after ~120s idle (cold load ≈ 70–280s).
>   The gateway runs a keep-warm ping every `TTS_KEEPWARM_S=90`s and a
>   startup warmup with `TTS_WARMUP_TIMEOUT_S=420` — do not set the ping
>   above the eviction window.
> - GLM's default `reasoning_effort` is `max` (silently returns empty
>   content on small budgets) — the gateway sends `low` for voice latency.
> - Unbounded LLM answers time out TTS; the gateway ships a concise
>   voice-first system prompt and strips markdown before synthesis.
>
> Gateway fixes made during integration: OpenAI-audio clients health-check
> the server ROOT (strip `/v1`), auto-contract detection now reads
> `/openapi.json` route maps (decisive vs ambiguous health paths),
> `language`/`response_format` omitted, async health helper fixed, voice
> mapping via `TTS_QWEN_VOICE`.

1. **Model locations + formats** — `python3 scripts/discover.py --models-root <root>`
   - Confirm the three directories (Whisper large-v3-turbo, Fish S2-Pro, Qwen3-TTS-1.7B) and their checkpoint layouts.
   - Whisper: if HF-format → run `convert.py` to a sibling `-ct2` dir; if already CT2 → point `STT_MODEL_DIR_HOST` straight at it.
2. **GPU headroom** — same report: free VRAM per GPU sets whether qwen TTS (≈6 GB) can run beside existing workloads; Fish (≈16 GB) likely needs its own window.
3. ~~GLM endpoint~~ — **verified**, see table above.
4. **ULA** — inspect its installed API surface on the host (its repo/docs), then implement `ULAAgent.run_task` against the VERIFIED contract. Until then it stays `NotConfigured` (no fake endpoints exist).
5. **TLS reuse** — check for an existing reverse proxy / trusted cert (Caddy/Traefik/nginx). If present, terminate WSS/HTTPS there and skip self-signed entirely; the compose gateway binds plain HTTP on the docker network by design.
6. **Home Assistant / CENA** — out of scope for the first end-to-end milestone; same verified-contract rule applies when added.

## TTS evaluation procedure (Phases 3/9)

- `bench_tts.py` runs identical phrases through qwen/fish, records synthesis
  time, realtime factor, VRAM delta, error rate, and saves WAV samples.
- **Streaming is claimed only after chunks are verified playable** — both
  worker contracts are full-buffer today; wiring streaming is a deliberate
  follow-up, not an assumption.
- Fish deploys under the `tts-fish` profile only, refuses to load below its
  VRAM floor, and is never auto-started.
- Browser speech synthesis remains the last fallback in the gateway's 503
  path — the avatar speaks something under every failure mode.

## Definition of done (Phase 11 acceptance)

On the Fire HD 10, over the LAN: TALK → speak → release → real transcript
appears → real GLM response arrives → gateway-synthesized speech plays →
avatar LISTENING→THINKING→SPEAKING→IDLE. No scripted responses in that
path; `?mock=1` remains for development. All provider failures degrade
gracefully (idle + toast, never a stuck state).
