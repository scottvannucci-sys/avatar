# Voice reliability and latency patch

## What changed

- `public/js/audio.js` and `js/audio.js`: ignore stale audio callbacks when a newer response is playing, distinguish autoplay restrictions from other playback errors, and prevent old audio callbacks from stopping the current turn.
- `public/js/app.js` and `js/app.js`: avoid emitting a second local audio-finished event on successful playback, and ignore server completion acknowledgements while audio is still playing.
- `public/js/ws.js` and `js/ws.js`: ignore older HTTP responses when a newer turn has been submitted, avoiding a delayed prior answer replacing the current one.
- `gateway/providers/llm_openai.py`: voice requests use a configurable 256-token default limit, reducing unnecessarily long voice generations; text requests remain at 1024.
- `docker-compose.yml`, `.env.example`: expose `VOICE_MAX_TOKENS`. Set to 512 if answers get cut short, or 128 for concise voice responses.

## Deployment

Back up the existing deployment. Copy the updated project, preserving your existing `.env`, TLS certificates, voice recordings, and local customizations. Run `docker compose up -d --build ai-voice-gateway` if deploying through Compose. If the avatar frontend is served by Node, restart that process too. Force-refresh the tablet page to bypass cached JavaScript.

## Important limitations

This patch does **not** implement sentence-level streaming TTS. The gateway still waits for the full GLM answer and a complete Qwen WAV. That larger architectural change needs a segmented audio protocol and queue; do not mistake the 256-token cap for true streaming. The bundled `workers/tts_qwen` is a placeholder, not your working port-8007 TTS service. Do not enable the `gpu` profile expecting it to replace your existing Qwen service.

## Validation

`node scripts/es5-check.js` and `python -m pytest -q tests/` (dependencies installed) should pass. Test rapid consecutive voice turns, interrupted playback, blocked autoplay, and normal spoken responses.
