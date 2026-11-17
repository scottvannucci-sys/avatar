"""Server-side environment discovery (Phase 1) — READ ONLY.

Run on the Ubuntu server BEFORE pointing .env at anything:

    python3 scripts/discover.py --models-root /srv/models

Produces a verified-facts report: model directories + checkpoint formats,
GPU/VRAM state, reachable inference endpoints (harmless GETs only), Docker
networks, and a Whisper-CT2 compatibility check. Never downloads, never
writes outside /tmp, never sends a generation request to an LLM.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import subprocess
import urllib.request
import urllib.error
from pathlib import Path

WHISPER_HINTS = ("whisper",)
QWEN_HINTS = ("qwen",)
FISH_HINTS = ("fish",)


def http_json(url: str, timeout: float = 4.0):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "lac-discovery/0.2"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        return e.code, None
    except Exception as e:
        return None, str(e)


def gpu_report() -> list:
    gpus = []
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=index,name,memory.total,memory.used,utilization.gpu",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10)
        for line in out.stdout.strip().splitlines():
            idx, name, total, used, util = [p.strip() for p in line.split(",")]
            gpus.append({"index": int(idx), "name": name,
                         "vram_total_mb": int(total), "vram_used_mb": int(used),
                         "util_pct": int(util),
                         "vram_free_mb": int(total) - int(used)})
    except Exception as e:
        gpus.append({"error": "nvidia-smi unavailable: %s" % e})
    return gpus


def docker_networks() -> list:
    if not shutil.which("docker"):
        return ["docker CLI not available"]
    try:
        out = subprocess.run(["docker", "network", "ls", "--format", "{{.Name}}"],
                             capture_output=True, text=True, timeout=10)
        return out.stdout.strip().splitlines()
    except Exception as e:
        return ["docker network ls failed: %s" % e]


def running_containers() -> list:
    if not shutil.which("docker"):
        return []
    try:
        out = subprocess.run(
            ["docker", "ps", "--format",
             "{{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}"],
            capture_output=True, text=True, timeout=10)
        rows = []
        for line in out.stdout.strip().splitlines():
            parts = line.split("\t")
            rows.append({"name": parts[0], "image": parts[1],
                         "ports": parts[2] if len(parts) > 2 else "",
                         "status": parts[3] if len(parts) > 3 else ""})
        return rows
    except Exception:
        return []


def classify_model_dir(p: Path) -> dict:
    files = {f.name.lower(): f for f in p.rglob("*") if f.is_file()}
    info = {"path": str(p), "size_gb": round(sum(f.stat().st_size for f in files.values()) / 1e9, 2)}

    def has(pred) -> bool:
        return any(pred(n) for n in files)

    if has(lambda n: "whisper" in n or (has(lambda m: m.endswith(".safetensors") or m.endswith(".bin"))
                                        and has(lambda m: m.startswith("tokenizer")))):
        ct2 = has(lambda n: n == "model.bin") and has(lambda n: n == "config.json")
        hf = has(lambda n: n.endswith(".safetensors")) and has(lambda n: n == "config.json")
        info["kind"] = ("whisper-ct2" if ct2 else "whisper-hf")
        info["faster_whisper_compatible"] = bool(ct2)
        info["needs_ct2_conversion"] = bool(hf and not ct2)
        info["family"] = "whisper"
    elif has(lambda n: "qwen" in n or "tts" in n) or "qwen" in p.name.lower():
        info["kind"] = "qwen-tts-candidate"
        info["family"] = "tts"
        info["files_sample"] = sorted(files)[:8]
    elif "fish" in p.name.lower() or has(lambda n: "fish" in n):
        info["kind"] = "fish-tts-candidate"
        info["family"] = "tts"
        info["files_sample"] = sorted(files)[:8]
    else:
        info["kind"] = "unknown"
        info["files_sample"] = sorted(files)[:8]
    return info


def find_models(root: Path) -> list:
    models = []
    if not root.is_dir():
        return [{"error": "models root not found: %s" % root}]
    for child in sorted(root.iterdir()):
        if child.is_dir() and not child.name.startswith("."):
            models.append(classify_model_dir(child))
    return models


def probe_endpoints(urls: list) -> list:
    out = []
    for url in urls:
        # harmless read-only probes only
        s1, b1 = http_json(url.rstrip("/") + "/healthz")
        s2, b2 = http_json(url.rstrip("/") + "/v1/models")
        out.append({"url": url, "healthz": (s1, b1 if isinstance(b1, dict) else None),
                    "v1_models": (s2, b2 if isinstance(b2, dict) else None)})
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--models-root", default=os.environ.get("MODELS_ROOT", "/srv/models"))
    ap.add_argument("--probe", default="",
                    help="comma-separated candidate endpoint URLs to probe harmlessly")
    ap.add_argument("--json-out", default="/tmp/lac-discovery.json")
    args = ap.parse_args()

    report = {
        "host": platform.node(),
        "os": platform.platform(),
        "gpus": gpu_report(),
        "docker_networks": docker_networks(),
        "running_containers": running_containers(),
        "models": find_models(Path(args.models_root)),
        "endpoints": probe_endpoints([u for u in args.probe.split(",") if u.strip()]),
        "notes": [
            "read-only pass; nothing downloaded, no generation requests sent",
            "whisper-ct2 dirs are usable directly by ai-stt (faster-whisper)",
            "whisper-hf dirs need convert.py (originals stay untouched)",
            "TTS runtimes are NOT probed for generation here; see INTEGRATION_PLAN.md",
        ],
    }

    text = json.dumps(report, indent=2, default=str)
    print(text)
    try:
        Path(args.json_out).write_text(text, encoding="utf-8")
        print("\nsaved: %s" % args.json_out)
    except OSError as e:
        print("\n(not saved: %s)" % e)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
