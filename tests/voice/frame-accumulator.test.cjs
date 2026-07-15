const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  CaptureFrameAccumulator,
  CaptureFrameError,
} = loadTs("src/main/agent/voice/audio/frame-accumulator.ts");

const traceId = "frame-trace-0001";
const frame = (sequence, value = 0.25, overrides = {}) => ({
  traceId,
  sequence,
  timestampMs: sequence * 20,
  durationMs: 20,
  sampleRate: 16000,
  channels: 1,
  rms: Math.abs(value),
  clippedSamples: 0,
  data: new Float32Array(320).fill(value),
  ...overrides,
});

{
  const accumulator = new CaptureFrameAccumulator(traceId);
  ok(accumulator.push(frame(0, 0.1)), "accumulator accepts the first valid frame");
  ok(accumulator.push(frame(2, 0.3)), "accumulator accepts a forward sequence gap");
  const { pcm, stats } = accumulator.finish();
  eq(pcm.length, 640, "batch compatibility joins accepted 20 ms frames once");
  ok(Math.abs(pcm[0] - 0.1) < 1e-6 && Math.abs(pcm[639] - 0.3) < 1e-6, "batch compatibility preserves frame order and samples");
  eq(stats.missingFrames, 1, "worklet/backpressure sequence gaps are observable");
  eq(stats.firstTimestampMs, 0, "first frame timestamp is retained");
  eq(stats.lastTimestampMs, 40, "last frame timestamp is retained");
}
{
  const accumulator = new CaptureFrameAccumulator(traceId, { maxFrames: 2 });
  accumulator.push(frame(0, 0.1));
  accumulator.push(frame(1, 0.2));
  eq(accumulator.push(frame(2, 0.3)), false, "capacity overflow is dropped without unbounded growth");
  const result = accumulator.finish();
  eq(result.stats.acceptedFrames, 2, "capacity limit bounds accepted frames");
  eq(result.stats.droppedForCapacity, 1, "capacity drops are counted");
  ok(Math.abs(result.pcm[0] - 0.1) < 1e-6, "capacity policy preserves the first phoneme");
}
{
  const accumulator = new CaptureFrameAccumulator(traceId);
  accumulator.push(frame(0));
  let duplicate;
  try {
    accumulator.push(frame(0));
  } catch (error) {
    duplicate = error;
  }
  ok(duplicate instanceof CaptureFrameError, "duplicate frame throws a typed capture error");
  eq(duplicate.category, "out-of-order", "duplicate frame is categorized as ordering failure");
}
{
  const invalidCases = [
    frame(0, 0.1, { traceId: "other-trace-0001" }),
    frame(0, 0.1, { sampleRate: 48000 }),
    frame(0, 0.1, { channels: 2 }),
    frame(0, 0.1, { durationMs: 10 }),
    frame(0, 0.1, { data: new Float32Array(319) }),
    frame(0, 0.1, { rms: Number.NaN }),
    frame(0, 0.1, { clippedSamples: 321 }),
  ];
  for (const invalid of invalidCases) {
    const accumulator = new CaptureFrameAccumulator(traceId);
    let error;
    try {
      accumulator.push(invalid);
    } catch (caught) {
      error = caught;
    }
    eq(error.category, "invalid-frame", "malformed frame fails closed");
  }
}
{
  let badTrace;
  try {
    new CaptureFrameAccumulator("../../secret");
  } catch (error) {
    badTrace = error;
  }
  eq(badTrace.category, "invalid-frame", "trace path traversal is rejected");
}
{
  const accumulator = new CaptureFrameAccumulator(traceId);
  accumulator.push(frame(0));
  accumulator.cancel();
  eq(accumulator.finish().pcm.length, 0, "cancelled stream releases all captured audio");
  let afterCancel;
  try {
    accumulator.push(frame(1));
  } catch (error) {
    afterCancel = error;
  }
  eq(afterCancel.category, "invalid-frame", "cancelled stream rejects late frames");
}

report("frame-accumulator");
