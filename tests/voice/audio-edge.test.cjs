const fs = require("fs");
const path = require("path");
const { loadTs, ok, eq, report, ROOT } = require("./esbuild-load.cjs");
const {
  CAPTURE_FRAME_MS,
  CAPTURE_FRAME_SAMPLES,
  LogicalFrameAssembler,
} = loadTs("src/notch-renderer/voice/audio-frame.ts");
const {
  AudioWorkletCapture,
  BoundedAudioFrameBuffer,
  SharedMicrophoneAudioEdge,
} = loadTs("src/notch-renderer/voice/audio-edge.ts");

function logicalFrame(sequence, value = 0.25) {
  const data = new Float32Array(CAPTURE_FRAME_SAMPLES).fill(value);
  return {
    sequence,
    timestampMs: sequence * CAPTURE_FRAME_MS,
    durationMs: CAPTURE_FRAME_MS,
    sampleRate: 16000,
    channels: 1,
    rms: Math.abs(value),
    clippedSamples: Math.abs(value) >= 0.999 ? data.length : 0,
    data,
  };
}

function message(sequence, value = 0.25, extra = {}) {
  const frame = logicalFrame(sequence, value);
  return {
    type: "frame",
    sequence,
    timestampMs: frame.timestampMs,
    durationMs: 20,
    sampleRate: 16000,
    channels: 1,
    rms: frame.rms,
    clippedSamples: frame.clippedSamples,
    droppedFrames: 0,
    data: frame.data.buffer,
    ...extra,
  };
}

(async () => {
  const assembler = new LogicalFrameAssembler(48000);
  const first = assembler.feed(new Float32Array(960).fill(0.5));
  eq(first.length, 1, "48 kHz input produces one logical 20 ms frame");
  eq(first[0].data.length, 320, "logical frame is exactly 320 samples");
  eq(first[0].timestampMs, 0, "first logical timestamp starts at zero");
  ok(Math.abs(first[0].rms - 0.5) < 1e-6, "downsampling preserves a constant signal");
  const next = assembler.feed(new Float32Array(1920).fill(-0.25));
  eq(next.map((frame) => frame.sequence), [1, 2], "logical frame sequence is monotonic across process blocks");
  eq(next.map((frame) => frame.timestampMs), [20, 40], "logical timestamps advance by exactly 20 ms");
  const oddRate = new LogicalFrameAssembler(44100);
  eq(oddRate.feed(new Float32Array(4410).fill(0.1)).length, 5, "44.1 kHz input is normalized to five 20 ms frames");
  const clipped = new LogicalFrameAssembler(16000).feed(new Float32Array(320).fill(1))[0];
  eq(clipped.clippedSamples, 320, "clipping is counted per logical frame");

  const bounded = new BoundedAudioFrameBuffer({ maxFrames: 2, maxBytes: 4096 });
  ok(bounded.push(logicalFrame(0, 0.1)), "bounded buffer accepts the first frame");
  ok(bounded.push(logicalFrame(1, 0.2)), "bounded buffer accepts up to its frame budget");
  eq(bounded.push(logicalFrame(2, 0.3)), false, "bounded buffer rejects overflow instead of growing");
  eq(bounded.stats().droppedFrames, 1, "buffer overflow is observable");
  const boundedPcm = bounded.toFloat32Array();
  eq(boundedPcm.length, 640, "batch compatibility copies only bounded frames");
  ok(
    Math.abs(boundedPcm[0] - 0.1) < 1e-6 &&
      Math.abs(boundedPcm[639] - 0.2) < 1e-6,
    "overflow preserves first phoneme and accepted order",
  );
  eq(bounded.drainFrames().map((frame) => frame.sequence), [0, 1], "streaming consumers can drain frames without a PCM copy");

  let captureSubscriber;
  let captureUnsubscribed = 0;
  const captureEvents = [];
  const frameMetrics = [];
  const fakeEdge = {
    subscribe: async (subscriber) => {
      captureSubscriber = subscriber;
      return () => captureUnsubscribed++;
    },
  };
  const capture = new AudioWorkletCapture({
    edge: fakeEdge,
    maxFrames: 1,
    onEvent: (event) => captureEvents.push(event),
  });
  await capture.start((rms, frameMs) => frameMetrics.push([rms, frameMs]));
  captureSubscriber.onFrame(logicalFrame(0, 0.4));
  captureSubscriber.onFrame(logicalFrame(1, 0.5));
  eq(frameMetrics, [[0.4, 20], [0.5, 20]], "bounded batch capacity does not stop live frame delivery");
  eq(captureEvents, [{ type: "dropped-frames", count: 1, source: "buffer" }], "recorder reports bounded capacity once without per-frame log flooding");
  eq(capture.stop().length, 320, "batch fallback returns the bounded accepted frame");
  eq(captureUnsubscribed, 1, "stopping capture releases its shared-edge subscription");

  let sharedSequenceSubscriber;
  const rebasedFrames = [];
  const sharedSequenceCapture = new AudioWorkletCapture({
    edge: {
      subscribe: async (subscriber) => {
        sharedSequenceSubscriber = subscriber;
        return () => {};
      },
    },
  });
  await sharedSequenceCapture.start((_rms, _frameMs, _hints, frame) =>
    rebasedFrames.push([frame.sequence, frame.timestampMs]),
  );
  sharedSequenceSubscriber.onFrame(logicalFrame(417, 0.2));
  sharedSequenceSubscriber.onFrame(logicalFrame(418, 0.2));
  eq(
    rebasedFrames,
    [[0, 0], [1, 20]],
    "foreground capture rebases a wake-owned shared sequence to a new trace",
  );
  sharedSequenceCapture.stop();

  let vadSubscriber;
  let vadHints;
  const vadCapture = new AudioWorkletCapture({
    edge: {
      subscribe: async (subscriber) => {
        vadSubscriber = subscriber;
        return () => {};
      },
    },
    neuralVad: { classify: () => 0.87 },
  });
  await vadCapture.start((_rms, _frameMs, hints) => { vadHints = hints; });
  vadSubscriber.onFrame(logicalFrame(0, 0.001));
  eq(vadHints, { neuralSpeechProbability: 0.87 }, "optional local VAD probability feeds endpoint hints");
  vadCapture.stop();

  let resolveSubscribe;
  let lateUnsubscribe = 0;
  const racingCapture = new AudioWorkletCapture({
    edge: {
      subscribe: () => new Promise((resolve) => { resolveSubscribe = resolve; }),
    },
  });
  const starting = racingCapture.start();
  eq(racingCapture.stop().length, 0, "stop during permission/start race is immediately empty");
  resolveSubscribe(() => lateUnsubscribe++);
  await starting;
  eq(lateUnsubscribe, 1, "late microphone acquisition is released after stop");

  const mediaListeners = new Map();
  const trackListeners = new Map();
  let trackStops = 0;
  let closeCalls = 0;
  let getUserMediaCalls = 0;
  const track = {
    addEventListener: (name, listener) => trackListeners.set(name, listener),
    stop: () => trackStops++,
    getSettings: () => ({ echoCancellation: true }),
    label: "USB Headset Microphone",
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const mediaDevices = {
    getUserMedia: async () => { getUserMediaCalls++; return stream; },
    addEventListener: (name, listener) => mediaListeners.set(name, listener),
    removeEventListener: (name) => mediaListeners.delete(name),
  };
  const posted = [];
  const port = { onmessage: null, postMessage: (value) => posted.push(value) };
  const node = {
    port,
    onprocessorerror: null,
    connect: () => {},
    disconnect: () => {},
  };
  const source = { connect: () => {}, disconnect: () => {} };
  const mute = { gain: { value: 1 }, connect: () => {}, disconnect: () => {} };
  const context = {
    audioWorklet: { addModule: async () => {} },
    createMediaStreamSource: () => source,
    createGain: () => mute,
    destination: {},
    close: async () => { closeCalls++; },
  };
  const permission = { state: "granted", onchange: null };
  const shared = new SharedMicrophoneAudioEdge({
    mediaDevices,
    permissions: { query: async () => permission },
    createContext: () => context,
    createNode: () => node,
    workletUrl: "test-worklet.js",
  });
  const receivedA = [];
  const receivedB = [];
  const edgeEvents = [];
  const releaseA = await shared.subscribe({
    onFrame: (frame) => receivedA.push(frame.sequence),
    onEvent: (event) => edgeEvents.push(event.type),
  });
  const releaseB = await shared.subscribe({
    onFrame: (frame) => receivedB.push(frame.sequence),
  });
  eq(getUserMediaCalls, 1, "wake and foreground subscribers share one microphone stream");
  port.onmessage({ data: message(0) });
  port.onmessage({ data: message(0) });
  port.onmessage({ data: message(1, 1, { droppedFrames: 2 }) });
  eq(receivedA, [0, 1], "shared edge rejects duplicate/non-monotonic frame messages");
  eq(receivedB, [0, 1], "shared edge fan-outs one transferred frame to every consumer");
  eq(posted, [{ type: "ack", sequence: 0 }, { type: "ack", sequence: 1 }], "shared edge acknowledges accepted worklet frames");
  eq(edgeEvents, ["device-profile", "clipping", "dropped-frames"], "applied device profile, clipping, and backpressure are explicit events");
  mediaListeners.get("devicechange")();
  permission.state = "denied";
  permission.onchange();
  trackListeners.get("ended")();
  node.onprocessorerror();
  eq(edgeEvents, ["device-profile", "clipping", "dropped-frames", "device-change", "permission-revoked", "device-removed", "processor-error"], "device, permission, and processor failures are explicit events");
  releaseA();
  ok(shared.isRunning(), "one remaining consumer keeps the microphone edge alive");
  releaseB();
  eq(trackStops, 1, "last consumer stops the shared microphone track");
  eq(closeCalls, 1, "last consumer closes the shared audio context");

  // A headset connected while wake/shared capture is already live must cause
  // the edge to reopen and re-run output-paired microphone selection.
  const changeListeners = new Map();
  let changeAcquisitions = 0;
  let changeTrackStops = 0;
  const changingMedia = {
    getUserMedia: async () => {
      changeAcquisitions++;
      const changingTrack = {
        label: "Microphone Array",
        getSettings: () => ({ deviceId: "default-mic", echoCancellation: true }),
        addEventListener: () => {},
        stop: () => changeTrackStops++,
      };
      return {
        getTracks: () => [changingTrack],
        getAudioTracks: () => [changingTrack],
      };
    },
    enumerateDevices: async () => [],
    addEventListener: (name, listener) => changeListeners.set(name, listener),
    removeEventListener: (name) => changeListeners.delete(name),
  };
  const changingContext = {
    audioWorklet: { addModule: async () => {} },
    createMediaStreamSource: () => source,
    createGain: () => mute,
    destination: {},
    close: async () => {},
  };
  const changingEdge = new SharedMicrophoneAudioEdge({
    mediaDevices: changingMedia,
    permissions: { query: async () => permission },
    createContext: () => changingContext,
    createNode: () => node,
    workletUrl: "test-worklet.js",
    deviceChangeDelayMs: 0,
  });
  const releaseChanging = await changingEdge.subscribe({ onFrame: () => {} });
  eq(changeAcquisitions, 1, "shared edge initially acquires one microphone");
  changeListeners.get("devicechange")();
  await new Promise((resolve) => setTimeout(resolve, 10));
  eq(changeAcquisitions, 2, "device change reopens capture and re-evaluates the microphone");
  ok(changeTrackStops >= 1, "old microphone stream is released during device re-selection");
  releaseChanging();

  const deniedEvents = [];
  const denied = new SharedMicrophoneAudioEdge({
    mediaDevices: {
      getUserMedia: async () => { throw new Error("denied"); },
    },
    permissions: { query: async () => permission },
    workletUrl: "unused.js",
  });
  await denied.subscribe({
    onFrame: () => {},
    onEvent: (event) => deniedEvents.push(event.type),
  }).catch(() => null);
  eq(deniedEvents, ["permission-denied"], "initial microphone denial is categorized");

  const worklet = fs.readFileSync(path.join(ROOT, "assets/voice-capture-worklet.js"), "utf8");
  ok(worklet.includes("MAX_IN_FLIGHT = 32"), "worklet has an explicit backpressure ceiling");
  ok(worklet.includes("[data]"), "worklet transfers frame buffers instead of cloning PCM");
  ok(worklet.includes('registerProcessor("foxy-capture-processor"'), "worklet registers the production processor ID");
  report("audio-edge");
})();
