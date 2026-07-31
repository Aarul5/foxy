const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { DuplexGovernor } = loadTs("src/notch-renderer/voice/duplex-governor.ts");

let now = 1_000;
const quietFrame = { rms: 0.001, clippedSamples: 0 };
function feed(governor, render, mic = quietFrame) {
  governor.observeRenderReference({
    turnId: 1,
    generation: 1,
    startAtMs: now,
    durationMs: 21,
    rms: render,
  });
  const metrics = governor.observeMicFrame(mic);
  now += 20;
  return metrics;
}

let naturalEnabled = false;
const conservative = new DuplexGovernor({
  naturalBargeInEnabled: () => naturalEnabled,
  now: () => now,
  minQualificationSamples: 12,
});
conservative.observeDevice({ echoCancellation: true, headset: true });
for (let i = 0; i < 20; i++) feed(conservative, 0.1);
eq(conservative.modeForPlayback(), "command", "natural interruption flag defaults to conservative command mode");

naturalEnabled = true;
const duckEvents = [];
let accepted = 0;
const modes = [];
const qualified = new DuplexGovernor({
  naturalBargeInEnabled: () => naturalEnabled,
  now: () => now,
  minQualificationSamples: 12,
  duckFrames: 2,
  acceptFrames: 18,
  onDuck: (value) => duckEvents.push({ value, at: now }),
  onAccept: () => accepted++,
  onModeChange: (mode, reason) => modes.push([mode, reason]),
});
qualified.observeDevice({ echoCancellation: true, headset: true });
for (let i = 0; i < 12; i++) feed(qualified, 0.1);
eq(qualified.modeForPlayback(), "full", "explicitly enabled headset session promotes only after calibration samples");
for (let i = 0; i < 18; i++) feed(qualified, 0.1, { rms: 0.05, clippedSamples: 0 });
eq(duckEvents[0].value, true, "independent near-end speech ducks playback before acceptance");
eq(accepted, 1, "qualified sustained double-talk accepts one natural interruption");
eq(qualified.consumeAcceptedBarge(), true, "accepted interruption is bound to one wake snapshot");
eq(qualified.consumeAcceptedBarge(), false, "accepted interruption cannot be replayed");
ok(qualified.metrics().erleProxyDb > -20, "ERLE proxy remains observable");

let semanticCandidates = 0;
let legacyAccepts = 0;
const semantic = new DuplexGovernor({
  naturalBargeInEnabled: () => true,
  semanticAuthorityEnabled: () => true,
  now: () => now,
  minQualificationSamples: 10,
  duckFrames: 2,
  acceptFrames: 8,
  onCandidate: () => semanticCandidates++,
  onAccept: () => legacyAccepts++,
});
semantic.observeDevice({ echoCancellation: true, headset: true });
for (let i = 0; i < 10; i++) feed(semantic, 0.1);
for (let i = 0; i < 12; i++)
  feed(semantic, 0.1, { rms: 0.05, clippedSamples: 0 });
eq(semanticCandidates, 1, "V3 path emits one reversible semantic candidate");
eq(legacyAccepts, 0, "renderer cannot accept a V3 semantic interruption");
eq(
  semantic.consumeAcceptedBarge(),
  true,
  "qualified V3 candidate authorizes one transcript snapshot without cancelling playback",
);
eq(
  semantic.consumeAcceptedBarge(),
  false,
  "qualified V3 snapshot authorization cannot be replayed",
);

const echoModes = [];
const echo = new DuplexGovernor({
  naturalBargeInEnabled: () => true,
  now: () => now,
  minQualificationSamples: 10,
  onModeChange: (mode, reason) => echoModes.push([mode, reason]),
});
echo.observeDevice({ echoCancellation: true, headset: true });
for (let i = 0; i < 10; i++) feed(echo, 0.08);
eq(echo.modeForPlayback(), "full", "headset session reaches full mode after minimum evidence");
echo.observeDevice({ echoCancellation: true, headset: false });
for (let i = 0; i < 100; i++) {
  const render = 0.04 + (i % 7) * 0.01;
  feed(echo, render, { rms: render * 0.72, clippedSamples: 0 });
}
eq(echo.modeForPlayback(), "command", "strong mic/render correlation immediately demotes full duplex");
ok(echoModes.some((entry) => entry[1] === "echo-leakage"), "echo demotion reason is observable");

const unsafe = new DuplexGovernor({ naturalBargeInEnabled: () => true, now: () => now });
unsafe.observeDevice({ echoCancellation: false, headset: false });
eq(unsafe.modeForPlayback(), "half", "missing applied echo cancellation forces half duplex");
unsafe.observeDevice({ echoCancellation: true, headset: true, changed: true });
eq(unsafe.modeForPlayback(), "command", "device change clears calibration and returns conservatively to command mode");

report("duplex-governor");
