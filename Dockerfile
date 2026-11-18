FROM nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04
ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip python3-venv libsndfile1 ffmpeg sox libsox-fmt-all && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /venv
ENV PATH=/venv/bin:$PATH
RUN pip install --no-cache-dir torch torchaudio --index-url https://download.pytorch.org/whl/cu128
RUN pip install --no-cache-dir qwen-tts fastapi 'uvicorn[standard]' soundfile numpy
WORKDIR /app
COPY app.py /app/app.py
EXPOSE 8007
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8007", "--workers", "1"]
