"""Persistent faster-whisper worker with legacy and framed in-memory protocols.

Legacy input remains an absolute float32 file path and returns ``OK\ttext``.
The primary streaming path uses bounded JSON lines: initialize, start, audio,
endpoint, cancel, health, and shutdown. Audio is base64 float32 PCM and is never
written to disk by this worker. A background inference thread lets stdin accept
new audio/cancel commands while growing-window transcription is running.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import threading
from dataclasses import dataclass, field
from typing import Any

import numpy as np
from faster_whisper import WhisperModel

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

MAX_LINE_BYTES = 4096
FRAME_SAMPLES = 320
MAX_FRAMES = 3000
EARLY_PARTIAL_INTERVAL_FRAMES = 50
LONG_TURN_PARTIAL_INTERVAL_FRAMES = 150
LONG_TURN_THRESHOLD_FRAMES = 500


@dataclass
class Turn:
    turn_id: int
    generation: int
    language: str | None
    frames: list[np.ndarray] = field(default_factory=list)
    last_frame_sequence: int = -1
    processed_frames: int = 0
    result_sequence: int = 0
    endpoint: bool = False
    cancelled: bool = False
    last_text: str = ""


def bounded_int(value: Any, field_name: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise ValueError(f"invalid {field_name}")
    return value


def emit(payload: dict[str, Any], lock: threading.Lock) -> None:
    line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    with lock:
        print(line, flush=True)


def result_payload(turn: Turn, kind: str, text: str = "") -> dict[str, Any]:
    payload: dict[str, Any] = {
        "type": "result",
        "kind": kind,
        "turnId": turn.turn_id,
        "generation": turn.generation,
        "sequence": turn.result_sequence,
    }
    turn.result_sequence += 1
    if kind in {"partial", "final"}:
        payload["text"] = text[:16000]
    return payload


def partial_interval_frames(turn: Turn) -> int:
    # Growing-window Whisper reprocesses the accumulated turn. Keep early
    # partials responsive, then reduce CPU churn once a turn exceeds 10s.
    return (
        LONG_TURN_PARTIAL_INTERVAL_FRAMES
        if len(turn.frames) >= LONG_TURN_THRESHOLD_FRAMES
        else EARLY_PARTIAL_INTERVAL_FRAMES
    )


def main() -> None:
    model_name = sys.argv[1] if len(sys.argv) > 1 else "base.en"
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    default_language = "en" if model_name.endswith(".en") else None
    output_lock = threading.Lock()
    model_lock = threading.Lock()
    condition = threading.Condition()
    current: Turn | None = None
    shutting_down = False

    def transcribe(audio: np.ndarray, language: str | None) -> str:
        with model_lock:
            segments, _info = model.transcribe(
                audio,
                language=language or default_language,
            )
            return "".join(segment.text for segment in segments).strip().replace(
                "\n", " "
            )

    def inference_loop() -> None:
        nonlocal current, shutting_down
        while True:
            with condition:
                condition.wait_for(
                    lambda: shutting_down
                    or (
                        current is not None
                        and not current.cancelled
                        and (
                            current.endpoint
                            or len(current.frames) - current.processed_frames
                            >= partial_interval_frames(current)
                        )
                    )
                )
                if shutting_down:
                    return
                turn = current
                if turn is None:
                    continue
                frame_count = len(turn.frames)
                is_final = turn.endpoint
                turn.processed_frames = frame_count
                audio = np.concatenate(turn.frames) if turn.frames else np.array([], dtype=np.float32)
            try:
                text = transcribe(audio, turn.language)
            except Exception:
                with condition:
                    if current is turn and not turn.cancelled:
                        emit(result_payload(turn, "error"), output_lock)
                        current = None
                continue
            with condition:
                if current is not turn or turn.cancelled:
                    continue
                if is_final:
                    emit(result_payload(turn, "final", text), output_lock)
                    current = None
                elif text != turn.last_text:
                    turn.last_text = text
                    emit(result_payload(turn, "partial", text), output_lock)

    thread = threading.Thread(target=inference_loop, name="foxy-whisper-stream", daemon=True)
    thread.start()
    print("READY", flush=True)

    for raw_line in sys.stdin:
        if len(raw_line.encode("utf-8", errors="ignore")) > MAX_LINE_BYTES:
            continue
        line = raw_line.strip()
        if not line:
            continue
        if not line.startswith("{"):
            # Legacy batch compatibility. Only accept an existing regular file.
            try:
                if not os.path.isfile(line):
                    raise ValueError("input file unavailable")
                audio = np.fromfile(line, dtype=np.float32)
                print("OK\t" + transcribe(audio, default_language), flush=True)
            except Exception:
                print("ERR\ttranscription failed", flush=True)
            continue

        command: Any = {}
        try:
            command = json.loads(line)
            if not isinstance(command, dict):
                raise ValueError("command must be an object")
            kind = command.get("type")
            if kind == "initialize":
                if command.get("protocol") != 1:
                    raise ValueError("unsupported protocol")
                emit({"type": "initialized", "protocol": 1}, output_lock)
            elif kind == "health":
                emit(
                    {
                        "type": "health",
                        "requestId": str(command.get("requestId", ""))[:64],
                        "state": "healthy",
                    },
                    output_lock,
                )
            elif kind == "start":
                turn_id = bounded_int(command.get("turnId"), "turnId")
                generation = bounded_int(command.get("generation"), "generation")
                language_raw = command.get("language")
                language = (
                    language_raw
                    if isinstance(language_raw, str) and len(language_raw) <= 35
                    else None
                )
                with condition:
                    if current is not None:
                        current.cancelled = True
                        emit(result_payload(current, "cancelled"), output_lock)
                    current = Turn(turn_id, generation, language)
                    condition.notify_all()
            elif kind == "audio":
                turn_id = bounded_int(command.get("turnId"), "turnId")
                generation = bounded_int(command.get("generation"), "generation")
                sequence = bounded_int(command.get("sequence"), "sequence")
                encoded = command.get("pcm")
                if not isinstance(encoded, str) or len(encoded) > 2048:
                    raise ValueError("invalid pcm")
                decoded = base64.b64decode(encoded, validate=True)
                if len(decoded) != FRAME_SAMPLES * 4:
                    raise ValueError("invalid pcm frame length")
                samples = np.frombuffer(decoded, dtype="<f4").copy()
                with condition:
                    if (
                        current is None
                        or current.turn_id != turn_id
                        or current.generation != generation
                        or current.endpoint
                        or current.cancelled
                        or sequence <= current.last_frame_sequence
                        or len(current.frames) >= MAX_FRAMES
                    ):
                        raise ValueError("audio turn mismatch")
                    current.last_frame_sequence = sequence
                    current.frames.append(samples)
                    condition.notify_all()
            elif kind == "endpoint":
                turn_id = bounded_int(command.get("turnId"), "turnId")
                generation = bounded_int(command.get("generation"), "generation")
                with condition:
                    if (
                        current is None
                        or current.turn_id != turn_id
                        or current.generation != generation
                    ):
                        raise ValueError("endpoint turn mismatch")
                    current.endpoint = True
                    condition.notify_all()
            elif kind == "cancel":
                turn_id = bounded_int(command.get("turnId"), "turnId")
                generation = bounded_int(command.get("generation"), "generation")
                with condition:
                    if (
                        current is not None
                        and current.turn_id == turn_id
                        and current.generation == generation
                    ):
                        current.cancelled = True
                        emit(result_payload(current, "cancelled"), output_lock)
                        current = None
                    condition.notify_all()
            elif kind == "shutdown":
                with condition:
                    shutting_down = True
                    if current is not None:
                        current.cancelled = True
                        current = None
                    condition.notify_all()
                break
            else:
                raise ValueError("unknown command")
        except Exception:
            # Protocol errors never echo submitted text/audio/path content.
            turn_id = command.get("turnId", 0) if isinstance(command, dict) else 0
            generation = command.get("generation", 0) if isinstance(command, dict) else 0
            if not isinstance(turn_id, int):
                turn_id = 0
            if not isinstance(generation, int):
                generation = 0
            emit(
                {
                    "type": "result",
                    "kind": "error",
                    "turnId": max(0, turn_id),
                    "generation": max(0, generation),
                    "sequence": 0,
                },
                output_lock,
            )

    with condition:
        shutting_down = True
        condition.notify_all()
    thread.join(timeout=2)


if __name__ == "__main__":
    main()
