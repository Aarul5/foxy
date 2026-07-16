import type { VoiceCaptureFramePayload } from "../../../../shared/voice-orchestration";

export type CaptureFrameErrorCategory =
  | "invalid-frame"
  | "out-of-order"
  | "capacity";

export class CaptureFrameError extends Error {
  constructor(readonly category: CaptureFrameErrorCategory, message: string) {
    super(message);
    this.name = "CaptureFrameError";
  }
}

export interface CaptureFrameAccumulatorOptions {
  maxFrames?: number;
  maxBytes?: number;
}

export interface CaptureFrameAccumulatorStats {
  acceptedFrames: number;
  acceptedBytes: number;
  missingFrames: number;
  droppedForCapacity: number;
  firstSequence?: number;
  lastSequence?: number;
  firstTimestampMs?: number;
  lastTimestampMs?: number;
}

/** Main-process bounded batch compatibility sink for streamed renderer frames. */
export class CaptureFrameAccumulator {
  private readonly frames: Float32Array[] = [];
  private readonly maxFrames: number;
  private readonly maxBytes: number;
  private acceptedBytes = 0;
  private missingFrames = 0;
  private droppedForCapacity = 0;
  private firstSequence: number | undefined;
  private lastSequence: number | undefined;
  private firstTimestampMs: number | undefined;
  private lastTimestampMs: number | undefined;
  private cancelled = false;

  constructor(
    readonly traceId: string,
    options: CaptureFrameAccumulatorOptions = {},
  ) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/.test(traceId)) {
      throw new CaptureFrameError("invalid-frame", "capture trace ID is invalid");
    }
    this.maxFrames = Math.max(1, options.maxFrames ?? 3_000);
    this.maxBytes = Math.max(1280, options.maxBytes ?? 4_194_304);
  }

  push(frame: VoiceCaptureFramePayload): boolean {
    if (this.cancelled)
      throw new CaptureFrameError("invalid-frame", "capture stream is cancelled");
    this.validate(frame);
    if (this.lastSequence !== undefined) {
      if (
        frame.sequence <= this.lastSequence ||
        (this.lastTimestampMs !== undefined &&
          frame.timestampMs <= this.lastTimestampMs)
      ) {
        throw new CaptureFrameError(
          "out-of-order",
          "capture frame sequence did not advance",
        );
      }
      this.missingFrames += frame.sequence - this.lastSequence - 1;
    }
    this.lastSequence = frame.sequence;
    this.lastTimestampMs = frame.timestampMs;
    this.firstSequence ??= frame.sequence;
    this.firstTimestampMs ??= frame.timestampMs;

    if (
      this.frames.length >= this.maxFrames ||
      this.acceptedBytes + frame.data.byteLength > this.maxBytes
    ) {
      this.droppedForCapacity++;
      return false;
    }
    this.frames.push(frame.data);
    this.acceptedBytes += frame.data.byteLength;
    return true;
  }

  finish(): { pcm: Float32Array; stats: CaptureFrameAccumulatorStats } {
    if (this.cancelled)
      return { pcm: new Float32Array(0), stats: this.stats() };
    const samples = this.frames.reduce((total, frame) => total + frame.length, 0);
    const pcm = new Float32Array(samples);
    let offset = 0;
    for (const frame of this.frames) {
      pcm.set(frame, offset);
      offset += frame.length;
    }
    return { pcm, stats: this.stats() };
  }

  cancel(): void {
    this.cancelled = true;
    this.frames.length = 0;
    this.acceptedBytes = 0;
  }

  stats(): CaptureFrameAccumulatorStats {
    return {
      acceptedFrames: this.frames.length,
      acceptedBytes: this.acceptedBytes,
      missingFrames: this.missingFrames,
      droppedForCapacity: this.droppedForCapacity,
      firstSequence: this.firstSequence,
      lastSequence: this.lastSequence,
      firstTimestampMs: this.firstTimestampMs,
      lastTimestampMs: this.lastTimestampMs,
    };
  }

  private validate(frame: VoiceCaptureFramePayload): void {
    if (
      frame.traceId !== this.traceId ||
      !Number.isSafeInteger(frame.sequence) ||
      frame.sequence < 0 ||
      typeof frame.timestampMs !== "number" ||
      !Number.isFinite(frame.timestampMs) ||
      frame.timestampMs < 0 ||
      frame.durationMs !== 20 ||
      frame.sampleRate !== 16_000 ||
      frame.channels !== 1 ||
      typeof frame.rms !== "number" ||
      !Number.isFinite(frame.rms) ||
      frame.rms < 0 ||
      !Number.isSafeInteger(frame.clippedSamples) ||
      frame.clippedSamples < 0 ||
      frame.clippedSamples > 320 ||
      !(frame.data instanceof Float32Array) ||
      frame.data.length !== 320
    ) {
      throw new CaptureFrameError("invalid-frame", "capture frame failed schema validation");
    }
  }
}
