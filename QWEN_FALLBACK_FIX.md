# Qwen voice fallback fix

The gateway previously silently fell back to the tablet browser voice whenever `audio_url` was null. This patch disables that fallback and displays an error instead, so failures are visible rather than disguised as success. It also changes the per-worker TTS lock wait from a hard-coded 20 seconds to `TTS_TIMEOUT_S`.

## Deploy

Back up your installation. Copy this patch over the same paths in your project, preserving `.env` and any certificates. Rebuild/restart the gateway and restart the frontend; force-refresh the Fire tablet browser.

```bash
docker compose up -d --build ai-voice-gateway
docker compose logs -f ai-voice-gateway
```

## Verify

Ensure `.env` contains `TTS_QWEN_URL=http://<3090-server-LAN-IP>:8007/v1`, `TTS_QWEN_CONTRACT=openai`, `TTS_QWEN_VOICE=assistant`, `TTS_QWEN_LANGUAGE=`. The IP must be reachable **from the gateway container**. Confirm `curl http://<3090-server-LAN-IP>:8007/ready` and direct POST `/v1/audio/speech` work from the gateway network. A successful `/api/turn` response should contain a non-null `audio_url`; if it is null, inspect gateway logs and provider connectivity.

This patch does not make TTS streaming or fix a failing TTS service. It prevents the browser voice from masking the failure.
