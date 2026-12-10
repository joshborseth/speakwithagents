#!/usr/bin/env python3
"""
Resident warm Kokoro-ONNX worker for SpeakWithAgents.
Loads the model once, then reads NDJSON lines from stdin:
  {"id": "1", "voice": "bm_george", "lang": "en-gb", "speed": 1.0, "text": "..."}
and writes NDJSON responses to stdout:
  {"id": "1", "sampleRate": 24000, "pcmBase64": "..."}
"""
import base64
import json
import os
import sys
import numpy as np
from kokoro_onnx import Kokoro


def main() -> None:
    model_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/.cache/kokoro-trial/models")
    onnx_path = os.path.join(model_dir, "kokoro-v1.0.onnx")
    voices_path = os.path.join(model_dir, "voices-v1.0.bin")

    kokoro = Kokoro(onnx_path, voices_path)
    sys.stdout.write(json.dumps({"ready": True, "voices": len(kokoro.get_voices())}) + "\n")
    sys.stdout.flush()

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            req_id = str(req["id"])
            text = str(req["text"])
            voice = str(req.get("voice", "af_heart"))
            lang = str(req.get("lang", "en-us"))
            speed = float(req.get("speed", 1.0))

            samples, sr = kokoro.create(text, voice=voice, speed=speed, lang=lang)
            clipped = np.clip(samples, -1.0, 1.0)
            pcm16 = (clipped * 32767.0).astype("<i2").tobytes()
            resp = {
                "id": req_id,
                "sampleRate": int(sr),
                "pcmBase64": base64.b64encode(pcm16).decode("ascii"),
            }
        except Exception as exc:
            resp = {"id": str(req.get("id", "")), "error": str(exc)}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
