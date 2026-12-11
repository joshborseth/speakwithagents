#!/usr/bin/env python3
"""
Resident warm Kokoro-ONNX worker for SpeakWithAgents.

Loads the model once, then reads NDJSON requests from stdin:
  {"id": "1", "voice": "bm_george", "lang": "en-gb", "speed": 1.0, "text": "..."}
  {"cancel": "1"}            stop request 1 after the sentence being synthesized

and writes NDJSON to stdout, one message per sentence so playback can start after the first:
  {"ready": true, "voices": 54}
  {"id": "1", "seq": 0, "sampleRate": 24000, "pcmBase64": "...", "final": false}
  {"id": "1", "seq": 1, "sampleRate": 24000, "pcmBase64": "...", "final": true}
  {"id": "1", "final": true, "cancelled": true}
  {"id": "1", "final": true, "error": "..."}

Requests run one at a time in arrival order. A reader thread keeps consuming stdin while a
request is being synthesized, so a cancel for it (or for a queued request) takes effect at the
next sentence boundary instead of after the whole text. The worker exits when stdin closes.
"""
import base64
import json
import os
import queue
import re
import sys
import threading

import numpy as np
from kokoro_onnx import Kokoro

SENTENCE_RE = re.compile(r"(?<=[.!?])\s+")
SENTENCE_PAUSE_S = 0.25
STOP = object()


def emit(message: dict) -> None:
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def read_requests(requests: "queue.Queue", cancelled: set, lock: threading.Lock) -> None:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if "cancel" in message:
            with lock:
                # A cancel can race its request's completion and then never be consumed.
                if len(cancelled) > 256:
                    cancelled.clear()
                cancelled.add(str(message["cancel"]))
        else:
            requests.put(message)
    requests.put(STOP)


def synthesize(kokoro: Kokoro, req: dict, cancelled: set, lock: threading.Lock) -> None:
    req_id = str(req.get("id", ""))
    try:
        text = str(req["text"])
        voice = str(req.get("voice", "af_heart"))
        lang = str(req.get("lang", "en-us"))
        speed = float(req.get("speed", 1.0))
        sentences = [s for s in SENTENCE_RE.split(text.strip()) if s] or [text]
        for seq, sentence in enumerate(sentences):
            with lock:
                if req_id in cancelled:
                    cancelled.discard(req_id)
                    emit({"id": req_id, "final": True, "cancelled": True})
                    return
            samples, sr = kokoro.create(sentence, voice=voice, speed=speed, lang=lang)
            final = seq == len(sentences) - 1
            if not final:
                samples = np.concatenate([samples, np.zeros(int(sr * SENTENCE_PAUSE_S), dtype=samples.dtype)])
            pcm16 = (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
            emit({
                "id": req_id,
                "seq": seq,
                "sampleRate": int(sr),
                "pcmBase64": base64.b64encode(pcm16).decode("ascii"),
                "final": final,
            })
    except Exception as exc:  # report every failure to the gateway, never die on one request
        emit({"id": req_id, "final": True, "error": str(exc)})
    finally:
        with lock:
            cancelled.discard(req_id)


def main() -> None:
    model_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/.cache/kokoro-trial/models")
    kokoro = Kokoro(os.path.join(model_dir, "kokoro-v1.0.onnx"), os.path.join(model_dir, "voices-v1.0.bin"))
    emit({"ready": True, "voices": len(kokoro.get_voices())})

    requests: "queue.Queue" = queue.Queue()
    cancelled: set = set()
    lock = threading.Lock()
    threading.Thread(target=read_requests, args=(requests, cancelled, lock), daemon=True).start()

    while True:
        req = requests.get()
        if req is STOP:
            return
        synthesize(kokoro, req, cancelled, lock)


if __name__ == "__main__":
    main()
