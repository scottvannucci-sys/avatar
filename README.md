# Qwen3-TTS stability patch

Replace `qwen-tts/app.py` and `qwen-tts/Dockerfile` in `/opt/llm/voice-services` with the supplied files. Keep the existing docker-compose.yml and voice recordings.

Optional Compose environment variables for `qwen-tts`:

```yaml
TTS_MAX_NEW_TOKENS: '512'
TTS_HARD_TIMEOUT_S: '90'
```

Then run:

```bash
cd /opt/llm/voice-services
docker compose up -d --build qwen-tts
docker compose logs -f qwen-tts
```

The first synthesis may still take time. `/ready` reports `busy` while inference is running, but stays HTTP 200 to avoid restarting the container during normal synthesis. Concurrent requests return HTTP 503. If synthesis runs longer than the hard timeout, the worker exits and Docker `restart: unless-stopped` starts a fresh process. This is a last-resort recovery measure and interrupts in-flight requests.

**Compatibility note:** `max_new_tokens` is passed through the Qwen3-TTS API's generation kwargs. If your installed qwen-tts version rejects it, check the container traceback and remove that argument pending a version-specific adjustment. `512` is an initial safety bound, not a tuned value; it may truncate long audio.

This patch does not install flash-attn; benchmark stability first. Keep the gateway's TTS timeout below the hard worker timeout.
