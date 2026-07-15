const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 320;
const FRAME_MS = 20;
const MAX_IN_FLIGHT = 32;

class FoxyCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sourcePerOutput = sampleRate / TARGET_SAMPLE_RATE;
    this.sourcePhase = 0;
    this.sourceSum = 0;
    this.sourceCount = 0;
    this.frame = new Float32Array(FRAME_SAMPLES);
    this.frameOffset = 0;
    this.sequence = 0;
    this.inFlight = 0;
    this.droppedFrames = 0;
    this.port.onmessage = (event) => {
      if (event.data?.type === "ack") {
        this.inFlight = Math.max(0, this.inFlight - 1);
      }
    };
  }

  process(inputs, outputs) {
    for (const output of outputs) {
      for (const channel of output) channel.fill(0);
    }
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let index = 0; index < input.length; index++) {
      const raw = Number.isFinite(input[index]) ? input[index] : 0;
      this.sourceSum += raw;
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
      if (this.frameOffset === FRAME_SAMPLES) this.emitFrame();
    }
    return true;
  }

  emitFrame() {
    if (this.inFlight >= MAX_IN_FLIGHT) {
      this.droppedFrames++;
      this.frame.fill(0);
      this.frameOffset = 0;
      this.sequence++;
      return;
    }
    let squareSum = 0;
    let clippedSamples = 0;
    for (const value of this.frame) {
      squareSum += value * value;
      if (Math.abs(value) >= 0.999) clippedSamples++;
    }
    const data = this.frame.buffer;
    this.port.postMessage(
      {
        type: "frame",
        sequence: this.sequence,
        timestampMs: this.sequence * FRAME_MS,
        durationMs: FRAME_MS,
        sampleRate: TARGET_SAMPLE_RATE,
        channels: 1,
        rms: Math.sqrt(squareSum / FRAME_SAMPLES),
        clippedSamples,
        droppedFrames: this.droppedFrames,
        data,
      },
      [data],
    );
    this.inFlight++;
    this.droppedFrames = 0;
    this.sequence++;
    this.frame = new Float32Array(FRAME_SAMPLES);
    this.frameOffset = 0;
  }
}

registerProcessor("foxy-capture-processor", FoxyCaptureProcessor);
