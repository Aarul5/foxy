const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  ContinuousTurnCapture,
} = loadTs("src/notch-renderer/voice/continuous-turn-capture.ts");

let now = 10_000;
let sample = 0;
let trace = 0;
const sent = [];
const capture = new ContinuousTurnCapture({
  now: () => now,
  createTraceId: () => `trace-${++trace}`,
  send: (payload) => sent.push(payload),
});

function observe(speechProbability, assistantSpeaking = false) {
  const data = new Float32Array(320);
  data.fill(speechProbability > 0.5 ? 0.03 : 0.001);
  const owned = {
    sessionId: "session-1",
    mediaEpoch: 1,
    deviceEpoch: 0,
    sourceSampleStart: sample,
    sourceSampleEnd: sample + data.length,
    frame: {
      sequence: sample / 320,
      timestampMs: now,
      durationMs: 20,
      sampleRate: 16000,
      channels: 1,
      rms: speechProbability > 0.5 ? 0.03 : 0.001,
      clippedSamples: 0,
      data,
    },
  };
  const evidence = {
    schemaVersion: 3,
    sessionId: "session-1",
    mediaEpoch: 1,
    deviceEpoch: 0,
    sourceSampleStart: sample,
    sourceSampleEnd: sample + data.length,
    durationMs: 20,
    rms: owned.frame.rms,
    speechProbability,
    echoRisk: "low",
    assistantSpeaking,
    occurredAtMs: now,
  };
  sample += data.length;
  now += 20;
  capture.observe(owned, evidence);
}

for (let index = 0; index < 20; index++) observe(0.02);
for (let index = 0; index < 25; index++) observe(0.95);
for (let index = 0; index < 33; index++) observe(0.02);
eq(sent.length, 1, "engaged speech commits after bounded endpoint silence");
ok(sent[0].pcm.length > 25 * 320, "pre-roll and complete utterance are preserved");
ok(
  sent[0].endpointAtMs - sent[0].captureStartedAtMs < 2_000,
  "continuous endpoint does not wait for the legacy 60-second limit",
);

for (let index = 0; index < 80; index++) observe(0.95, true);
eq(sent.length, 1, "assistant playback cannot enter the ordinary idle turn capture");

for (let index = 0; index < 20; index++) observe(0.02);
for (let index = 0; index < 18; index++) observe(0.9);
for (let index = 0; index < 33; index++) observe(0.01);
eq(sent.length, 2, "capture resets cleanly for the next continuous turn");
eq(sent[1].traceId, "trace-2", "each committed turn gets a fresh trace identity");

report("continuous-turn-capture");
