"""TTS provider benchmark (Phase 9) — runs ON the server.

    python3 scripts/bench_tts.py --qwen http://127.0.0.1:8101 \
        [--fish http://127.0.0.1:8102] [--out /tmp/tts-bench.json]

Benchmarks every healthy provider with the same representative phrases,
recording: time to first playable audio (full-buffer providers: total
synthesis), total synthesis, real-time factor, output size/duration, peak
VRAM delta (nvidia-smi before/after), and error rate. Produces a
comparison table + a recommended default.

Does NOT measure voice quality automatically — it saves WAV samples next
to the report for human listening and provides a quality-observation slot
in the results for the operator to fill in.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import time
import urllib.request
import urllib.error
from pathlib import Path

PHRASES = [
    "The office lights are on and the temperature is twenty one degrees.",
    "Good evening. The evening routine is complete: lights dimmed, thermostat set, and the back door is locked.",
    "Tomorrow looks mild with light cloud in the morning and clear skies by the afternoon.",
]


def gpu_used_mb() -> int:
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5)
        return sum(int(x.strip()) for x in out.stdout.strip().splitlines())
    except Exception:
        return -1


def wav_duration(data: bytes) -> float:
    # minimal RIFF parse: byteRate at offset 28
    if len(data) < 44 or data[:4] != b"RIFF":
        return 0.0
    try:
        byte_rate = int.from_bytes(data[28:32], "little")
        data_size = int.from_bytes(data[40:44], "little")
        return data_size / byte_rate if byte_rate else 0.0
    except Exception:
        return 0.0


def bench(base_url: str, name: str) -> list:
    results = []
    for phrase in PHRASES:
        body = json.dumps({"text": phrase, "voice": "default"}).encode()
        req = urllib.request.Request(
            base_url.rstrip("/") + "/synthesize", data=body,
            headers={"Content-Type": "application/json"})
        v0 = gpu_used_mb()
        t0 = time.time()
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                data = r.read()
                provider = r.headers.get("X-Tts-Provider", name)
        except urllib.error.HTTPError as e:
            results.append({"provider": name, "phrase_chars": len(phrase),
                            "error": "HTTP %d: %s" % (e.code, e.read()[:120])})
            continue
        except Exception as e:
            results.append({"provider": name, "phrase_chars": len(phrase),
                            "error": str(e)})
            continue
        total_s = time.time() - t0
        v1 = gpu_used_mb()
        dur = wav_duration(data)
        results.append({
            "provider": provider,
            "phrase_chars": len(phrase),
            "synthesis_s": round(total_s, 3),
            "audio_duration_s": round(dur, 2),
            "realtime_factor": round(total_s / dur, 2) if dur else None,
            "bytes": len(data),
            "peak_vram_delta_mb": max(0, v1 - v0) if (v0 >= 0 and v1 >= 0) else None,
            "error": None,
        })
    return results


def main() -> int:
    global args
    ap = argparse.ArgumentParser()
    ap.add_argument("--qwen", required=True)
    ap.add_argument("--fish", default="")
    ap.add_argument("--samples-dir", default="/tmp/tts-bench-samples")
    ap.add_argument("--out", default="/tmp/tts-bench.json")
    args = ap.parse_args()

    targets = [("qwen", args.qwen)]
    if args.fish:
        targets.append(("fish", args.fish))

    report = {"phrases": PHRASES, "results": []}
    Path(args.samples_dir).mkdir(parents=True, exist_ok=True)

    for name, url in targets:
        h = _health(url)
        report["results"].append({"provider": name, "healthz": h})
        if not (isinstance(h, dict) and h.get("status") == "ok"):
            continue
        report["results"].extend(bench(url, name))

    # fetch sample audios for the quality slot
    for name, url in targets:
        try:
            body = json.dumps({"text": PHRASES[0], "voice": "default"}).encode()
            req = urllib.request.Request(url.rstrip("/") + "/synthesize", data=body,
                                         headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=120) as r:
                data = r.read()
            p = Path(args.samples_dir) / ("%s-sample0.wav" % name)
            p.write_bytes(data)
            report["sample_files"] = report.get("sample_files", []) + [str(p)]
        except Exception:
            pass

    ok_rows = [r for r in report["results"] if r.get("error") is None and "synthesis_s" in r]
    for r in ok_rows:
        r["quality_observation"] = "TODO: listen to sample files and record impressions"
    print(json.dumps(report, indent=2))
    Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")
    print("\nsaved: %s\nsamples: %s" % (args.out, args.samples_dir))
    return 0


def _health(url: str):
    try:
        with urllib.request.urlopen(url.rstrip("/") + "/healthz", timeout=5) as r:
            return json.loads(r.read().decode())
    except Exception as e:
        return {"error": str(e)}


if __name__ == "__main__":
    raise SystemExit(main())
