const fs = require("fs");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceDeviceController } = loadTs(
  "src/notch-renderer/voice/voice-device-controller.ts",
);

function frame(sequence, fill = 0.1) {
  return {
    sequence,
    timestampMs: sequence * 20,
    durationMs: 20,
    sampleRate: 16_000,
    channels: 1,
    rms: Math.abs(fill),
    clippedSamples: 0,
    data: new Float32Array(320).fill(fill),
  };
}

class FakeEdge {
  subscriptions = [];
  releases = 0;
  deferred = null;

  subscribe(subscriber) {
    this.subscriptions.push(subscriber);
    if (this.deferred) {
      return this.deferred.promise.then(() => () => this.releases++);
    }
    return Promise.resolve(() => this.releases++);
  }

  emitFrame(value) {
    this.subscriptions.at(-1)?.onFrame(value);
  }

  emitEvent(value) {
    this.subscriptions.at(-1)?.onEvent?.(value);
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

(async () => {
  const edge = new FakeEdge();
  const engaged = [];
  const local = [];
  const states = [];
  const controller = new VoiceDeviceController({
    edge,
    preRollFrames: 3,
    onEngagedFrame: (value) => engaged.push(value),
    onLocalFrame: (value) => local.push(value),
    onState: (value) => states.push(value),
  });

  await controller.openSession("session-a", "engaged");
  eq(edge.subscriptions.length, 1, "engaged session subscribes immediately");
  eq(controller.snapshot().transport, "live", "continuous transport becomes live");
  edge.emitFrame(frame(0));
  eq(engaged.length, 1, "engaged frames are delivered without a trigger window");
  eq(local.length, 1, "local processing sees the same continuously owned frame");
  eq(
    {
      sessionId: engaged[0].sessionId,
      mediaEpoch: engaged[0].mediaEpoch,
      deviceEpoch: engaged[0].deviceEpoch,
      sourceSampleStart: engaged[0].sourceSampleStart,
      sourceSampleEnd: engaged[0].sourceSampleEnd,
    },
    {
      sessionId: "session-a",
      mediaEpoch: 1,
      deviceEpoch: 0,
      sourceSampleStart: 0,
      sourceSampleEnd: 320,
    },
    "frames carry stable session, media, device, and sample identity",
  );

  edge.emitFrame(frame(1));
  edge.emitFrame(frame(2));
  edge.emitFrame(frame(3));
  eq(controller.snapshotPreRoll().length, 3, "pre-roll is bounded by frame count");
  eq(
    controller.snapshotPreRoll()[0].sequence,
    1,
    "bounded pre-roll retains the newest frames",
  );
  const detachedPreRoll = controller.snapshotPreRoll();
  detachedPreRoll[0].data[0] = 9;
  ok(
    controller.snapshotPreRoll()[0].data[0] !== 9,
    "pre-roll snapshots cannot mutate controller-owned audio",
  );

  const engagedBeforeMonitor = engaged.length;
  await controller.setPrivacyMode("local_monitor");
  edge.emitFrame(frame(4));
  eq(
    engaged.length,
    engagedBeforeMonitor,
    "local-monitor audio is never delivered to an egress-capable callback",
  );
  eq(local.length, 5, "local-monitor frames remain available to local classifiers");
  eq(
    controller.snapshotPreRoll().length,
    0,
    "local-monitor pre-roll is not externally observable",
  );
  await controller.setPrivacyMode("engaged");
  eq(
    controller.snapshotPreRoll().length,
    0,
    "entering engaged mode drops all pre-consent local-monitor audio",
  );
  edge.emitFrame(frame(5));
  eq(engaged.at(-1).sourceSampleStart, 5 * 320, "sample identity remains monotonic");

  edge.emitEvent({ type: "device-change" });
  eq(controller.snapshot().deviceEpoch, 1, "device change advances device epoch");
  eq(
    controller.snapshot().highestSourceSample,
    0,
    "device change resets the device-relative source sample",
  );
  eq(controller.snapshotPreRoll().length, 0, "device change clears stale pre-roll");
  edge.emitFrame(frame(6));
  eq(engaged.at(-1).sourceSampleStart, 0, "new device epoch starts at sample zero");

  controller.mute();
  eq(edge.releases, 1, "mute releases the microphone subscription immediately");
  eq(controller.snapshot().transport, "stopped", "mute stops transport");
  edge.emitFrame(frame(7));
  eq(
    engaged.at(-1).frame.sequence,
    6,
    "late frames after mute are quarantined by subscription generation",
  );

  const lateEdge = new FakeEdge();
  lateEdge.deferred = deferred();
  const lateController = new VoiceDeviceController({ edge: lateEdge });
  const opening = lateController.openSession("session-race", "engaged");
  lateController.kill("test-kill");
  lateEdge.deferred.resolve();
  await opening;
  eq(lateEdge.releases, 1, "late subscription completion is released after kill");
  eq(lateController.snapshot().lifecycle, "closed", "kill remains authoritative");
  eq(lateController.snapshot().privacyMode, "muted", "kill latches edge mute");

  const faultEdge = new FakeEdge();
  const faultController = new VoiceDeviceController({ edge: faultEdge });
  await faultController.openSession("session-fault", "engaged");
  faultEdge.emitEvent({ type: "permission-revoked" });
  eq(faultController.snapshot().lifecycle, "faulted", "privacy failures fault closed");
  eq(faultController.snapshot().privacyMode, "muted", "privacy failure mutes capture");
  eq(
    faultController.snapshot().errorCategory,
    "permission-revoked",
    "fault category is bounded metadata",
  );

  const source = fs.readFileSync(
    "src/notch-renderer/voice/voice-device-controller.ts",
    "utf8",
  );
  ok(
    !/wake-listener|VOICE_WAKE|WakeListener/.test(source),
    "continuous device ownership has no dependency on the legacy wake gate",
  );
  ok(states.some((state) => state.transport === "starting"), "starting state is observable");

  report("v3-continuous-media");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
