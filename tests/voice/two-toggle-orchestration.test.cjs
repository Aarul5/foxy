const { loadTs, eq, report } = require("./esbuild-load.cjs");
const { VoiceController } = loadTs("src/notch-renderer/voice/controller.ts");
const { ConversationManager } = loadTs(
  "src/main/agent/voice/orchestration/conversation-manager.ts",
);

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

(async () => {
  let frameCallback;
  let controller;
  let trace = 0;
  const frames = [];
  const ends = [];
  const cancels = [];
  const stopOptions = [];
  const manager = new ConversationManager({
    sessionId: "two-toggle-session",
    traceIdFactory: () => `manager-trace-${++trace}`,
    onFlushPlayback: (request) => controller.onStopSpeaking(request),
  });
  controller = new VoiceController({
    recorder: {
      start: async (onFrame) => {
        frameCallback = onFrame;
      },
      stop: (options) => {
        stopOptions.push(options);
        return new Float32Array([0.1]);
      },
    },
    tts: { speak: () => {}, playChunk: () => {}, cancel: () => {} },
    sendAudio: () => {},
    sendAudioFrame: (payload) => {
      frames.push(payload);
      void manager.beginCapture(payload.traceId);
    },
    endAudioStream: (payload) => ends.push(payload),
    cancelAudioStream: (payload) => cancels.push(payload),
    abort: () => {},
    setState: () => {},
  });

  // Reproduce the field failure: main still believes an old response is
  // speaking because its renderer playback acknowledgement was lost.
  await manager.runLegacyTurn("stale response", undefined, async () => {
    await manager.markSpeechPlanned("stale-segment");
  });
  eq(manager.getSnapshot().state, "speaking", "precondition reproduces stale authoritative speech");

  controller.toggle();
  await new Promise((resolve) => setImmediate(resolve));
  frameCallback(0.05, 20, undefined, logicalFrame);
  await manager.whenIdle();
  eq(controller.getState(), "recording", "old speech flush cannot stop a newly started recording");
  eq(manager.getSnapshot().state, "listening", "first frame transfers authority to the replacement turn");

  controller.toggle();
  eq(controller.getState(), "thinking", "second hotkey stops recording and begins processing");
  eq(frames.length, 1, "one logical frame belongs to the replacement stream");
  eq(ends.length, 1, "second hotkey closes exactly one replacement stream");
  eq(cancels, [], "healthy two-toggle flow does not cancel its replacement stream");
  eq(stopOptions, [{ returnPcm: false }], "microphone recorder is released exactly once");

  manager.dispose();
  report("two-toggle-orchestration");
})();
