# Local AI Companion — Browser Avatar v0.1 → Voice Assistant v0.2

A futuristic, browser-based AI avatar: an animated energy core rendered with
HTML5 Canvas 2D, driven by a transport-independent event system. This is the
visual and interaction foundation for a self-hosted, whole-house voice
assistant intended to eventually replace Alexa on Amazon Fire tablets and
Raspberry Pi satellites.

**v0.1 (shipped):** visual identity, six states, mock pipeline, dev controls.
**v0.2 (this tree):** real voice backend — FastAPI gateway, Whisper STT,
GLM conversational LLM, Qwen3-TTS/Fish TTS workers, WebSocket event
protocol, multi-device sessions, Docker profiles, auth. **Read
[INTEGRATION_PLAN.md](INTEGRATION_PLAN.md) before deploying to the server** —
it separates verified facts from what must be confirmed on the host.

![states](shots/idle.png)

---

## v0.2 quick start

### Gateway + avatar (no GPU needed, frontend demo identical to v0.1)

```bash
cp .env.example .env        # set AUTH_TOKENS + ALLOWED_ORIGINS for LAN use
docker compose up -d --build ai-voice-gateway
# avatar + gateway on http://<server>:8090
```

### Full voice stack (RTX 3090 server)

```bash
python3 scripts/discover.py --models-root /srv/models   # verify models/GPUs/endpoints
# point .env at the DISCOVERED paths/endpoints (STT_MODEL_DIR_HOST, LLM_BASE_URL, ...)
docker compose --profile gpu up -d --build              # gateway + STT + Qwen TTS
# optional premium voice: docker compose --profile tts-fish up -d --build
```

### Local development (Windows/Linux, no Docker)

```bash
.venv/Scripts/python -m uvicorn gateway.main:app --port 8090   # gateway serves public/
.venv/Scripts/python -m pytest tests/ -q                       # 34 tests
node scripts/probe-e2e.js 9333                                 # browser E2E (see scripts/)
```

- The frontend automatically uses the WebSocket transport; add **`?mock=1`**
  for the scripted v0.1 demo mode (kept for development/rollback).
- `?device=<id>&name=&room=` selects the satellite identity
  (default: `fire-hd10-office`, office).
- Audio recording: MediaRecorder (webm/opus) with a WAV fallback for old Silk.

### v0.1 rollback

The v0.1 node server still works unchanged: `node server.js` serves the same
`public/` frontend with mock transport. The frontend also falls back to
scripted behavior via `?mock=1` against the gateway. Nothing from v0.1 was
removed.

---

## v0.2 architecture

```
gateway/            FastAPI voice gateway
  settings.py       env-driven config (no hard-coded endpoints)
  events.py         THE envelope schema (validated, seq-stamped)
  auth.py           device tokens, origin policy, constant-time compare
  sessions.py       devices, sessions, replay buffers, history retention
  turns.py          turn lifecycle + cooperative cancellation
  hub.py            event emission + WS fan-out
  ws.py             /ws endpoint: hello/replay/cancel/hint frames
  routers/
    turn.py         POST /api/turn: STT→LLM→TTS pipeline (voice + text)
    providers_api.py  /api/stt /api/tts /api/chat[/stream] (satellites)
    ops.py          healthz readyz devices diagnostics
  providers/
    base.py         STT/TTS/LLM/Agent interfaces + error taxonomy
    stt_http.py     ai-stt client
    tts_impl.py     ai-tts-qwen/fish clients + Piper fallback
    llm_openai.py   OpenAI-compatible chat adapter (SSE streaming)
    ula.py          ULA agent adapter — disabled until verified contract
    registry.py     health-cached, preference-ordered provider chain
workers/
  stt/              faster-whisper worker + non-destructive CT2 conversion
  tts_qwen/         Qwen3-TTS worker (VRAM-gated, verified-runtime stub)
  tts_fish/         Fish S2-Pro worker (16 GB floor, profile-gated)
tests/              34 tests + worker-contract test doubles + browser E2E
scripts/            discovery, benchmark, capture/probe suites
```

### Event envelope (WS, both directions shaped server→client)

```json
{"id":"evt_…","seq":42,"ts":"…Z","event":"assistant.transcript",
 "device_id":"fire-hd10-office","session_id":"sess_…","turn_id":"turn_…",
 "payload":{"role":"user","text":"…"}}
```

Client frames: `hello{last_seq}` (replay), `ping`, `cancel_turn{turn_id}`,
`hint{muted|audio_finished}`. Audio never traverses the event socket.

### Turn flow (Phase 5)

TALK press → mic stream + waveform → release → `POST /api/turn` (webm/wav)
→ VAD+STT → `assistant.transcript` → THINKING → LLM stream (cancellable)
→ `assistant.response` (+`audio_url` when a TTS provider is healthy)
→ SPEAKING → `<audio>` playback (amplitude-analysed) → hint `audio_finished`
→ IDLE. New turns auto-cancel stale ones; every event carries `turn_id`.

### Security posture (Phase 8)

Device-token auth (constant-time), origin allow-list, rate limits,
size/duration caps, transcripts RAM-only by default, no raw audio logging,
no credentials in frontend, least-privilege provider config, destructive
tool actions require ULA-side confirmation (adapter not yet wired). TLS:
prefer an existing trusted reverse proxy (see INTEGRATION_PLAN §5) — the
self-signed path from v0.1 remains available for quick tests.

---

# v0.1 avatar documentation (unchanged)

### Desktop / any machine with Node

```bash
npm start            # serves on http://localhost:8090
```

### Docker (Ubuntu 24.04 server, LAN-visible) — v0.1 single-container mode

```bash
docker compose up -d --build ai-voice-gateway
# or the legacy node server:  docker compose -f docker-compose.v01.yml up -d
# then open from any device on the LAN:  http://<server-ip>:8090
```

- Port: **8090** (change via `PORT` env var in `docker-compose.yml`).
- Health check: `GET /healthz` → `{"status":"ok",...}` (wired into the
  container healthcheck and compose).
- The container runs as the non-root user, binds only the listed
  port, uses no host networking and mounts nothing.

### HTTPS for microphone testing (important)

Browsers only grant microphone access on **secure origins**. The visual demo
works fine over plain HTTP, but to test real mic capture:

```bash
npm run cert                              # self-signed cert into ./certs/
docker compose up -d --build avatar-tls   # uncomment the avatar-tls service first
# open https://<server-ip>:9443 on the tablet and accept the warning once
```

The compose file ships with a commented-out `avatar-tls` service that mounts
`./certs` read-only and exposes `9443`. Alternatively run `npm run cert` and
start `node server.js` with `TLS=1` directly.

---

## Using it on the Fire HD 10 (2017, Fire OS 5.7)

1. On the tablet, open **Silk** and go to `http://<server-ip>:8090`.
2. For the best demo, add the page to a Silk bookmark and use the URL
   parameters below; `?kiosk=1` hides HUD chrome and requests fullscreen on
   first tap.
3. For real microphone capture use the HTTPS URL (port 9443) — Silk on Fire
   OS 5 follows Android 5.1's secure-origin rule for `getUserMedia`.

**Compatibility notes (v0.1):**

- The entire frontend is **ES5 JavaScript** (no arrow functions, classes,
  template literals, Promises, `let/const`) audited by `npm run check`,
  because Silk on Fire OS 5.7 is Chromium ~37-era. The ES5 audit is part of
  the verification suite and runs in CI-able form via `node scripts/es5-check.js`.
- No WebGL, no CSS grid, no `backdrop-filter`, no `ctx.ellipse`, no emoji
  glyphs in UI labels — all were avoided deliberately.
- Rendering targets ~30 FPS on the tablet via an adaptive quality governor
  (levels 3/2/1) that measures real frame cost and downgrades automatically;
  you can pin quality with `?quality=1|2|3` or in the dev panel.
- Animation fully pauses when the tab/page is hidden.
- v0.1 was verified on desktop Chromium via CDP-driven screenshots, state
  probes, and input injection (see *Verification* below). Fire-stock-browser
  behavior is covered by the ES5/compat constraints above but not physically
  tested on hardware yet — if anything misrenders, the dev panel's quality
  control and `?quality=1` are the first fallbacks.

---

## URL parameters

| Param | Values | Effect |
|---|---|---|
| `state` | `idle listening thinking speaking executing error` | jump to a state after boot (pinned against mock overrides for 6 s) |
| `mock` | `conversation` \| `agent` | auto-run a scripted scenario |
| `dev` | `1` | open the developer panel |
| `kiosk` | `1` | minimal chrome, fullscreen on first tap |
| `quality` | `1` \| `2` \| `3` | pin render quality (disables auto-governor) |

Examples:

```
http://<server>:8090/?state=executing
http://<server>:8090/?mock=conversation
http://<server>:8090/?mock=agent&kiosk=1
```

## Keyboard shortcuts (desktop)

`1–6` states · `C` conversation scenario · `A` agent task · `X` connection
drop/recovery · `M` mic mute · `F` fullscreen · `D` or `` ` `` developer panel.

Long-press anywhere on the canvas (≈0.65 s) also opens the developer panel.

---

## The six states

| State | Visual language |
|---|---|
| **IDLE** | slow breathing pulse, lazy ring rotation, occasional energy fluctuations |
| **LISTENING** | brighter core, rings expand, waveform driven by real/simulated mic |
| **THINKING** | rings counter-rotate at different speeds, orbiting particles, purple highlight, scan line + spinner |
| **SPEAKING** | core pulses with speech envelope, waveforms react, organic movement |
| **EXECUTING** | teal activity pattern, 270° progress ring, orbiting data ticks, task chip with detail + progress bar |
| **ERROR** | subdued red warning pulse, status flips to *Reconnecting…*, auto-recovery ripple |

Transitions are time-blended: every animation parameter (hue, speed, spread,
amplitude…) interpolates between state profiles, and rotation phases are
accumulated (never reset), so switching states mid-motion never snaps.

---

## Architecture

```
index.html + css/app.css        HUD (status dot, task chip, transcript,
                                PTT, mute, fullscreen, dev panel) — old-Chromium-safe CSS
js/
  util.js        ES5 helpers (damping, noise, color mixing, rAF polyfill)
  events.js      EventBus — THE event contract (see below)
  audio.js       micLevel/speechLevel: real getUserMedia+WebAudio when
                 available, simulated envelopes otherwise (never errors)
  state.js       state machine with blended animation profiles
  render.js      canvas engine: DPR-capped sizing, rAF loop, adaptive
                 quality governor, visibility pause, perf EMAs
  avatar.js      the visual core: cached nebula bg, pre-rendered glow
                 sprites, rings, waveform arcs, particles, state overlays
  mock.js        scripted scenario player (conversation / agent / drop)
  adapters.js    future-backend stubs: WebSocket/HTTP transports,
                 Whisper (STT), TTS (Piper/Kokoro), ULA (GLM agent),
                 CENA, Home Assistant — none called at runtime
  dev.js         developer panel
  app.js         conductor: wires everything, owns HUD + input + URL params
server.js        zero-dependency Node static server (+ /healthz, TLS opt)
scripts/         make-cert.js, es5-check.js, node-harness.js,
                 capture.js + probe-*.js (CDP verification suite)
public/          exact copy of the frontend, served by server.js
```

### Event contract (transport-independent)

Every present or future backend speaks ONLY these events on the bus —
the renderer never knows what transport produced them:

```
assistant.connected        assistant.disconnected      assistant.state_changed
assistant.transcript       assistant.response          assistant.audio_started
assistant.audio_level      assistant.audio_finished    assistant.error
agent.task_started         agent.task_progress         agent.task_completed
agent.task_failed
```

`assistant.state_changed` payloads emitted by the avatar itself carry
`source:'avatar'`; external state commands (mock, future gateway) are
applied by the app. The mock generator (`js/mock.js`) demonstrates a full
conversation cycle and a full agent cycle; `js/adapters.js` documents the
integration seams for the future Ubuntu voice gateway (faster-whisper,
Piper/Kokoro, GLM-5.3-Flash via ULA, CENA, Home Assistant) without assuming
any of their schemas.

### Audio behavior

- **Mic:** on HTTPS (or localhost) the first PTT press requests real capture
  via `navigator.mediaDevices.getUserMedia` (with the legacy callback API as
  fallback for old Chromium); levels come from a WebAudio AnalyserNode.
  Denied or unsupported → transparent fallback to a simulated speech-like
  envelope (a toast explains it). Mute toggles real track `enabled` when
  available.
- **Speech:** responses are spoken with **real system TTS voices** via the
  Web Speech API (`speechSynthesis`) — actual words, zero backend, zero
  cloud (uses the voices installed on the device: Google/Microsoft voices on
  desktop, the Android TTS engine on Fire tablets). The visual envelope is
  driven by real word-boundary events, so the core pulses with the actual
  speech. If TTS is unavailable or gesture-blocked, it falls back
  automatically to the WebAudio murmur synth (visual rhythm only). Browsers
  require one user interaction (any click / PTT press) before audio can
  start — after that, scenario playback is audible.
  `playSpeech(url)` remains the seam where Piper/Kokoro audio will attach
  (with real playback analysis when the platform allows).

---

## Developer panel

Long-press the canvas, press `` ` ``/`D`, or open `?dev=1`:

- switch all six states,
- run conversation / agent / connection-drop scenarios,
- force simulated mic + level slider (with live MIC/SPK meters),
- simulate a speech burst,
- pin render quality (auto-governor can be overridden),
- live FPS / frame cost / DPR / resolution readout,
- manual disconnect / reconnect.

---

## Verification (how v0.1 was tested)

Everything below runs against the real app in headless Chrome over CDP
(no npm dependencies; Node 18+):

```bash
npm start &                                  # or the docker container
node scripts/node-harness.js                 # boots the real modules against a fake DOM,
                                             # plays a scenario, dumps bus/DOM effects
node scripts/capture.js shots 9333           # screenshots of all states + scenarios
node scripts/probe-flow.js 9333 conversation # samples the live state machine every 400 ms
node scripts/probe-flow.js 9333 agent
node scripts/probe-tts.js 9333               # click PTT -> conversation -> real TTS speech check
node scripts/probe-trace.js 9333             # traces state/speech-mode/level through the scenario
node scripts/probe-interact.js 9333          # injects real mouse input: PTT, mute, dev panel
node scripts/probe-drop.js 9333              # connection drop + recovery cycle
node scripts/probe-small.js 9333             # 7-inch satellite layout (1280x800)
npm run check                                # ES5 audit for Fire OS 5 compatibility
```

Start a debug Chrome for the probe scripts:

```
chrome --headless=new --remote-debugging-port=9333 --user-data-dir=<dir>
```

Results recorded during v0.1 verification:

- state flows observed live: `idle → thinking → speaking → idle`
  (conversation) and `idle → thinking → executing → speaking` (agent);
- core hue per state verified by pixel analysis (thinking=violet, error=red,
  speaking=brightest cyan, idle dimmest);
- real mic capture verified end-to-end with Chrome's fake media device:
  `mediaDevices.getUserMedia` resolves, AnalyserNode levels flow
  (`scripts/probe-audio.js`);
- speech verified end-to-end with real system TTS: `Google US English`
  voice speaks the response text, envelope follows word boundaries
  (level 0.20–0.71), utterance `onend` returns SPEAKING → IDLE;
  murmur fallback chain covers TTS-blocked/unavailable browsers;
- halo sprite falloff verified by pixel strip: the old glow-edge square
  region now reads darker than background (no visible square);
- PTT press → `listening` + button `active` class; release → conversation
  scenario auto-plays; mute click → `hbtn muted` class + muted flag;
- connection cycle: `Connected → Reconnecting…(error state) → Reconnected`;
- dev panel opens via `?dev=1`, long-press and keyboard, state buttons work;
- zero console errors across all captures;
- adaptive quality governor and hidden-tab pause verified in the engine;
- ES5 audit clean across all 10 frontend files.

---

## Performance notes (Fire HD 10 target)

- Canvas 2D only; glow via pre-rendered sprite palette + `lighter`
  compositing — no `shadowBlur`, no `ctx.filter`, no per-frame gradients.
- Zero steady-state allocations in the render loop (pooled particles,
  pre-allocated Float32 waveform history, reused profile object).
- DPR capped at 2 (1.25 at quality 2, 1 at quality 1).
- Background rendered once per size into an offscreen canvas.
- Quality governor: downgrade when frame cost > 24 ms sustained, upgrade
  when < 13 ms with headroom, 4 s cooldown; dev panel override wins.
- `visibilitychange` fully stops the loop when hidden.

---

## Roadmap hooks (v0.2+)

1. Real WebSocket transport to the Ubuntu voice gateway (`adapters.js`
   `WebSocketAdapter` is ready; wire it in `app.js` where `MockTransport`
   is constructed, keep the mock as a fallback).
2. PTT → record audio (MediaRecorder if available, else raw PCM capture) →
   `WhisperAdapter.transcribe()`.
3. `assistant.response` → `TTSAdapter.synthesize()` → `audio.playSpeech(url)`.
4. Agent/ULA and CENA task events arrive over the same socket and drive the
   existing `agent.task_*` UI unchanged.

---

## Project layout & files

```
├── index.html              frontend entry (source of truth)
├── css/app.css             all styles
├── js/                     ES5 frontend modules (see Architecture)
├── public/                 served copy — regenerated by copying the above
├── server.js               static server + /healthz (+ optional TLS)
├── scripts/                cert gen, ES5 audit, CDP verification suite
├── Dockerfile              node:20-slim, non-root, healthcheck
├── docker-compose.yml      port 8090 (+ commented TLS service on 9443)
├── package.json            npm start / cert / check
└── shots/                  verification screenshots (all states + scenarios)
```

## License

MIT (prototype).
