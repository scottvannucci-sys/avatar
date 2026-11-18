import io
import logging
import os
import threading
import time
from contextlib import asynccontextmanager

import soundfile as sf
import torch
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field
from qwen_tts import Qwen3TTSModel
from starlette.concurrency import run_in_threadpool

logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
log = logging.getLogger('qwen-tts')
model = None
voice_prompt = None
inference_lock = threading.Lock()

MAX_NEW_TOKENS = int(os.getenv('TTS_MAX_NEW_TOKENS', '512'))
HARD_TIMEOUT_S = float(os.getenv('TTS_HARD_TIMEOUT_S', '90'))


def reference_files():
    return (os.getenv('VOICE_WAV', '/voices/assistant.wav'),
            os.getenv('VOICE_TEXT_FILE', '/voices/assistant.txt'))


@asynccontextmanager
async def lifespan(app):
    global model, voice_prompt
    model = Qwen3TTSModel.from_pretrained(
        os.environ['MODEL_PATH'], device_map='cuda:0', dtype=torch.bfloat16
    )
    wav_path, txt_path = reference_files()
    if not os.path.isfile(wav_path) or not os.path.isfile(txt_path):
        raise RuntimeError('Reference WAV or transcript is missing')
    with open(txt_path, encoding='utf-8') as f:
        ref_text = f.read().strip()
    if not ref_text:
        raise RuntimeError('Reference transcript is empty')
    if hasattr(model, 'create_voice_clone_prompt'):
        voice_prompt = model.create_voice_clone_prompt(
            ref_audio=wav_path, ref_text=ref_text, x_vector_only_mode=False
        )
        log.info('Voice clone prompt cached at startup')
    else:
        log.warning('Installed qwen-tts lacks create_voice_clone_prompt; using reference files per request')
        voice_prompt = None
    app.state.ref_text = ref_text
    log.info('Model loaded; max_new_tokens=%d hard_timeout=%.1fs', MAX_NEW_TOKENS, HARD_TIMEOUT_S)
    yield


app = FastAPI(lifespan=lifespan)


class SpeechRequest(BaseModel):
    model: str = 'qwen3-tts-base'
    input: str = Field(min_length=1, max_length=4000)
    voice: str = 'assistant'
    language: str = 'English'


def synthesize(text, language):
    if not inference_lock.acquire(blocking=False):
        raise HTTPException(status_code=503, detail='Qwen TTS is busy; retry shortly')

    started = time.monotonic()
    watchdog = None
    try:
        # GPU inference cannot safely be interrupted by cancelling an HTTP request.
        # If generation exceeds the hard limit, exit the process so Docker restarts it.
        def terminate_stuck_worker():
            log.critical('TTS inference exceeded %.1fs; exiting for Docker recovery', HARD_TIMEOUT_S)
            os._exit(1)

        watchdog = threading.Timer(HARD_TIMEOUT_S, terminate_stuck_worker)
        watchdog.daemon = True
        watchdog.start()

        kwargs = dict(text=text, language=language, max_new_tokens=MAX_NEW_TOKENS)
        if voice_prompt is not None:
            kwargs['voice_clone_prompt'] = voice_prompt
        else:
            wav_path, _ = reference_files()
            kwargs.update(ref_audio=wav_path, ref_text=app.state.ref_text,
                          x_vector_only_mode=False)

        with torch.inference_mode():
            wavs, sr = model.generate_voice_clone(**kwargs)
        buffer = io.BytesIO()
        sf.write(buffer, wavs[0], sr, format='WAV')
        audio = buffer.getvalue()
        log.info('TTS success chars=%d seconds=%.2f bytes=%d gpu_allocated_mb=%.0f',
                 len(text), time.monotonic() - started, len(audio),
                 torch.cuda.memory_allocated() / 1048576)
        return audio
    except Exception:
        log.exception('TTS inference failed after %.2fs', time.monotonic() - started)
        raise
    finally:
        if watchdog is not None:
            watchdog.cancel()
        inference_lock.release()


@app.get('/health')
def health():
    return {'status': 'running'}


@app.get('/ready')
def ready():
    if model is None:
        raise HTTPException(503, 'model not loaded')
    wav_path, txt_path = reference_files()
    return {'status': 'ready' if not inference_lock.locked() else 'busy',
            'reference_voice_configured': os.path.isfile(wav_path) and os.path.isfile(txt_path)}


@app.post('/v1/audio/speech')
async def speech(request: SpeechRequest):
    if model is None:
        raise HTTPException(503, 'model not loaded')
    if request.voice != 'assistant':
        raise HTTPException(400, 'only assistant voice configured')
    if inference_lock.locked():
        raise HTTPException(503, 'Qwen TTS is busy; retry shortly')
    audio = await run_in_threadpool(synthesize, request.input, request.language)
    return Response(content=audio, media_type='audio/wav')
