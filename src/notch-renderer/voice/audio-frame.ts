export const CAPTURE_SAMPLE_RATE = 16_000;
export const CAPTURE_FRAME_MS = 20;
export const CAPTURE_FRAME_SAMPLES = 320;

export interface LogicalCaptureFrame {
  sequence: number;
  timestampMs: number;
  durationMs: number;
  sampleRate: 16000;
  channels: 1;
  rms: number;
  clippedSamples: number;
  data: Float32Array;
}

/** Deterministic reference assembler used by fixtures and non-worklet sources. */
export class LogicalFrameAssembler {
  private readonly sourcePerOutput: number;
  private sourcePhase = 0;
  private sourceSum = 0;
  private sourceCount = 0;
  private frame = new Float32Array(CAPTURE_FRAME_SAMPLES);
  private frameOffset = 0;
  private sequence = 0;

  constructor(private readonly sourceSampleRate: number) {
    if (!Number.isFinite(sourceSampleRate) || sourceSampleRate < CAPTURE_SAMPLE_RATE) {
      throw new Error("capture source sample rate must be at least 16 kHz");
    }
    this.sourcePerOutput = sourceSampleRate / CAPTURE_SAMPLE_RATE;
  }

  feed(input: Float32Array): LogicalCaptureFrame[] {
    const output: LogicalCaptureFrame[] = [];
    for (let index = 0; index < input.length; index++) {
      const sample = Number.isFinite(input[index]) ? input[index] : 0;
      this.sourceSum += sample;
      this.sourceCount++;
      this.sourcePhase++;
      if (this.sourcePhase + 1e-9 < this.sourcePerOutput) continue;
      const normalized = Math.max(
        -1,
        Math.min(1, this.sourceSum / Math.max(1, this.sourceCount)),
      );
      this.frame[this.frameOffset++] = normalized;
      this.sourcePhase -= this.sourcePerOutput;
      this.sourceSum = 0;
      this.sourceCount = 0;
      if (this.frameOffset !== CAPTURE_FRAME_SAMPLES) continue;
      output.push(this.finishFrame());
    }
    return output;
  }

  private finishFrame(): LogicalCaptureFrame {
    let squareSum = 0;
    let clippedSamples = 0;
    for (const sample of this.frame) {
      squareSum += sample * sample;
      if (Math.abs(sample) >= 0.999) clippedSamples++;
    }
    const result: LogicalCaptureFrame = {
      sequence: this.sequence,
      timestampMs: this.sequence * CAPTURE_FRAME_MS,
      durationMs: CAPTURE_FRAME_MS,
      sampleRate: CAPTURE_SAMPLE_RATE,
      channels: 1,
      rms: Math.sqrt(squareSum / this.frame.length),
      clippedSamples,
      data: this.frame,
    };
    this.sequence++;
    this.frame = new Float32Array(CAPTURE_FRAME_SAMPLES);
    this.frameOffset = 0;
    return result;
  }
}
