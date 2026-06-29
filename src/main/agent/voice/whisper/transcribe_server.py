"""Foxy voice — persistent faster-whisper transcription worker.

Spawned once by the main process (model load is ~6s, so it must NOT happen per
utterance). Protocol over stdio, one message per line:
  - on startup prints  READY            once the model is loaded
  - reads a line = absolute path to a raw float32 (little-endian) mono 16kHz PCM
    file; transcribes it and prints  OK\\t<text>   (text may be empty)
  - on failure prints  ERR\\t<message>
All stdout is UTF-8 (transcripts may be non-ASCII; the default Windows cp1252
console encoding would otherwise crash on e.g. Tamil/Hindi text).

Usage: python transcribe_server.py [model_name]   (default base.en)
"""

import sys
import numpy as np
from faster_whisper import WhisperModel

# Force UTF-8 stdio regardless of the OS console codepage.
sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def main() -> None:
    model_name = sys.argv[1] if len(sys.argv) > 1 else "base.en"
    # int8 on CPU = fast + small; English-only model unless a multilingual name
    # (no ".en" suffix) is passed, in which case let Whisper auto-detect.
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    language = "en" if model_name.endswith(".en") else None
    print("READY", flush=True)

    for line in sys.stdin:
        path = line.strip()
        if not path:
            continue
        try:
            audio = np.fromfile(path, dtype=np.float32)
            segments, _info = model.transcribe(audio, language=language)
            text = "".join(s.text for s in segments).strip().replace("\n", " ")
            print("OK\t" + text, flush=True)
        except Exception as exc:  # noqa: BLE001 — report any failure to the parent
            print("ERR\t" + str(exc).replace("\n", " "), flush=True)


if __name__ == "__main__":
    main()
