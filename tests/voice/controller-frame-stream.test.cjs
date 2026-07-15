const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceController } = loadTs("src/notch-renderer/voice/controller.ts");

const logicalFrame = {
  sequence: 0,
  timestampMs: 0,
  durationMs: 20,
  sampleRate: 16000,
  channels: 1,
  rms: 0.05,
  clippedSamples: 0,
  data: new Float32Array(320).fill(0.05),
};

function create(options = {}) {
  const calls = {
    frames: [],
    ends: [],
    cancels: [],
    legacy: [],
    stopOptions: [],
  };
  let callback;
  const controller = new VoiceController({
    recorder: {
      start: async (onFrame) => { callback = onFrame; },
      stop: (stopOptions) => {
        calls.stopOptions.push(stopOptions);
        return new Float32Array([0.1]);
      },
    },
    tts: { speak: () => {}, playChunk: () => {}, cancel: () => {} },
    sendAudio: (payload) => calls.legacy.push(payload),
    sendAudioFrame: (payload) => calls.frames.push(payload),
    endAudioStream: (payload) => calls.ends.push(payload),
    cancelAudioStream: (payload) => calls.cancels.push(payload),
    abort: () => {},
    setState: () => {},
    ...options,
  });
  return { controller, calls, emit: (...args) => callback(...args) };
}

(async () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  {
    const { controller, calls, emit } = create();
    controller.toggle();
    await tick();
    emit(0.05, 20, undefined, logicalFrame);
    controller.toggle();
    eq(calls.frames.length, 1, "worklet frame is sent incrementally before endpoint");
    ok(!!calls.frames[0].traceId, "streamed frame carries the active capture trace");
    eq(calls.ends.length, 1, "manual endpoint sends a metadata-only stream end");
    eq(calls.legacy.length, 0, "feature-on capture sends no full-turn PCM payload");
    eq(calls.stopOptions, [{ returnPcm: false }], "streaming stop avoids a full PCM compatibility copy");
    eq(controller.getState(), "thinking", "stream end retains the existing thinking transition");
  }
  {
    const { controller, calls, emit } = create({
      createEndpoint: () => ({ feed: () => "cancel" }),
    });
    controller.toggle();
    await tick();
    emit(0.001, 20, undefined, logicalFrame);
    eq(calls.cancels[0].reason, "no-speech", "dead-air endpoint cancels the main accumulator");
    eq(controller.getState(), "idle", "dead-air streaming capture returns idle");
  }
  {
    const { controller, calls } = create();
    controller.toggle();
    await tick();
    controller.onCaptureUnavailable();
    eq(calls.cancels[0].reason, "capture-unavailable", "device loss cancels streamed capture");
    eq(calls.stopOptions[0], { returnPcm: false }, "device loss releases capture without a batch copy");
  }
  report("controller-frame-stream");
})();
