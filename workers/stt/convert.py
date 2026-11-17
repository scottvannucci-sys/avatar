"""Convert the original Whisper Large v3 Turbo checkpoint to CTranslate2.

Run ON THE SERVER after scripts/discover.py confirms the snapshot format:

    python workers/stt/convert.py \
        --input /srv/models/whisper-large-v3-turbo \
        --output /srv/models/whisper-large-v3-turbo-ct2

- NEVER modifies the original directory (output is a sibling, refuses to
  overwrite existing output unless --force),
- large-v3-turbo is an official OpenAI whisper HF checkpoint; the standard
  conversion path is ct2-transformers-converter (installed with
  ctranslate2) — this wrapper verifies the input layout first and prints
  the exact commands, then runs the conversion with fp16 weights.
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path


def inspect_input(path: Path) -> list:
    """Return human-readable verification of the snapshot layout."""
    checks = []
    names = {p.name.lower() for p in path.rglob("*") if p.is_file()}
    has_weights = any(n.endswith(".safetensors") or n.endswith(".bin") for n in names)
    has_config = "config.json" in names
    has_tokenizer = any(n.startswith("tokenizer") for n in names)
    checks.append(("weights (safetensors/pytorch_model.bin)", has_weights))
    checks.append(("config.json", has_config))
    checks.append(("tokenizer files", has_tokenizer))
    return checks


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True, help="original HF snapshot dir (read-only)")
    ap.add_argument("--output", required=True, help="CT2 output dir (created fresh)")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--quant", default="float16", choices=["float16", "int8", "float32"])
    args = ap.parse_args()

    src = Path(args.input).resolve()
    dst = Path(args.output).resolve()
    if not src.is_dir():
        print("input directory not found: %s" % src)
        return 1
    if src == dst or src in dst.parents or dst in src.parents:
        print("refusing: input and output overlap")
        return 1
    if dst.exists():
        if args.force:
            print("removing existing output (forced): %s" % dst)
            shutil.rmtree(dst)
        else:
            print("output exists, not touching it: %s\n(re-run with --force to replace)" % dst)
            return 1

    print("input: %s" % src)
    ok_all = True
    for label, ok in inspect_input(src):
        print("  [%s] %s" % ("x" if ok else " ", label))
        ok_all = ok_all and ok
    if not ok_all:
        print("\nlayout does not look like a HF Whisper snapshot; inspect manually.")
        return 1

    cmd = [
        sys.executable, "-m", "ctranslate2.converters.transformers",
        "--model", str(src),
        "--output_dir", str(dst),
        "--quantization", args.quant,
    ]
    print("\nrunning: %s\n" % " ".join(cmd))
    try:
        subprocess.run(cmd, check=True)
    except FileNotFoundError:
        print("ctranslate2 is not installed in this environment:")
        print("  pip install ctranslate2 transformers")
        return 1
    except subprocess.CalledProcessError as e:
        print("conversion failed (%d); the original snapshot was NOT modified." % e.returncode)
        return 1

    print("\nOK: wrote %s (original untouched)" % dst)
    print("point STT_MODEL_DIR at this directory and restart ai-stt.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
