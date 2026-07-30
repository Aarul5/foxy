const fs = require("fs");
const path = require("path");
const { loadTs, ok, eq, report, ROOT } = require("./esbuild-load.cjs");
const { PlaybackAcknowledger } = loadTs(
  "src/notch-renderer/voice/playback-acknowledger.ts",
);
const {
  calculateHeardTextEnd,
  buildPlaybackReconciliation,
} = loadTs("src/main/agent/session-v3/heard-state.ts");
const {
  sanitizeVoiceV3PlaybackAcknowledgement,
} = loadTs("src/main/agent/voice/playback/v3-playback-ack.ts");
const {
  initialSessionProjection,
} = loadTs("src/main/agent/session-v3/state.ts");

function identity(sequence, start, count) {
  return {
    sessionId: "session-heard-1",
    turnId: "turn-1",
    generationId: 3,
    utteranceId: "utterance-1",
    chunkSequence: sequence,
    sourceSampleRate: 10_000,
    sourceSampleStart: start,
    sourceSampleCount: count,
    contentHash: `${sequence + 1}`.repeat(64),
    deviceEpoch: 2,
  };
}

function throws(fn, pattern, message) {
  try {
    fn();
    ok(false, message);
  } catch (error) {
    ok(pattern.test(String(error && error.message)), message);
  }
}

(async () => {
  const emitted = [];
  const acknowledger = new PlaybackAcknowledger({
    now: () => 1234,
    emit: (value) => emitted.push(value),
  });
  acknowledger.schedule(identity(0, 0, 10_000), 1, 1);
  acknowledger.schedule(identity(1, 10_000, 10_000), 2, 1);
  acknowledger.tick(0.9);
  eq(emitted, [], "no playback is reported before the render clock starts");
  acknowledger.tick(1);
  acknowledger.tick(1.5);
  acknowledger.tick(2.5);
  acknowledger.tick(2.4);
  acknowledger.stop(2.6, "confirmed_interruption", "scheduler_estimate");
  eq(
    emitted.map((item) => item.type),
    ["started", "progress", "progress", "progress", "stopped"],
    "render clock produces one start, advancing progress only, and one stop",
  );
  eq(
    emitted.map((item) => item.acknowledgementSequence),
    [0, 1, 2, 3, 4],
    "acknowledgment sequence is contiguous",
  );
  eq(
    emitted.at(-1).highestContiguousSample,
    16_000,
    "interruption cut point maps to the source-sample clock",
  );
  ok(
    emitted.every(
      (item) =>
        !("text" in item) &&
        !("audio" in item) &&
        !("bytes" in item),
    ),
    "playback acknowledgments are content-free",
  );
  const countAfterStop = emitted.length;
  acknowledger.tick(4);
  eq(
    emitted.length,
    countAfterStop,
    "late clock updates cannot advance a stopped utterance",
  );

  const invalid = new PlaybackAcknowledger({ emit: () => {} });
  invalid.schedule(identity(0, 0, 1_000), 1, 0.1);
  throws(
    () => invalid.schedule(identity(1, 1_001, 1_000), 1.1, 0.1),
    /not sample-contiguous/,
    "sample gaps fail closed at the renderer",
  );

  const planned = {
    turnId: "turn-1",
    generationId: 3,
    textRef: "text-ref-1",
    textHash: "a".repeat(64),
    textLength: 20,
    totalSamples: 1_000,
  };
  const exact = {
    alignmentId: "alignment-1",
    precision: "exact",
    segments: [
      { textStart: 0, textEnd: 10, sampleStart: 0, sampleEnd: 500 },
      { textStart: 10, textEnd: 20, sampleStart: 500, sampleEnd: 1_000 },
    ],
  };
  for (let sample = 0; sample <= 1_000; sample++) {
    const expected = sample < 500 ? 0 : sample < 1_000 ? 10 : 20;
    eq(
      calculateHeardTextEnd(planned, exact, {
        highestContiguousSample: sample,
        highestDeviceAcknowledgedSample: sample,
        confidence: "device_ack",
        stopped: true,
      }),
      expected,
      `sample boundary ${sample} never commits a partial alignment segment`,
    );
  }
  eq(
    calculateHeardTextEnd(planned, exact, {
      highestContiguousSample: 650,
      highestDeviceAcknowledgedSample: 0,
      confidence: "scheduler_estimate",
      stopped: true,
    }),
    0,
    "scheduler-only progress cannot overstate heard history",
  );
  eq(
    calculateHeardTextEnd(
      planned,
      { alignmentId: "unknown", precision: "unknown", segments: [] },
      {
        highestContiguousSample: 1_000,
        highestDeviceAcknowledgedSample: 0,
        confidence: "scheduler_estimate",
        stopped: true,
      },
    ),
    0,
    "unknown alignment cannot infer text from a scheduler estimate",
  );
  eq(
    calculateHeardTextEnd(
      planned,
      { alignmentId: "unknown", precision: "unknown", segments: [] },
      {
        highestContiguousSample: 1_000,
        highestDeviceAcknowledgedSample: 1_000,
        confidence: "device_ack",
        stopped: true,
      },
    ),
    20,
    "exact full completion may commit an otherwise unaligned utterance",
  );

  const state = {
    ...initialSessionProjection("session-heard-1"),
    plannedUtterances: { "utterance-1": planned },
    utteranceAlignments: { "utterance-1": exact },
    heardByUtterance: {
      "utterance-1": {
        generationId: 3,
        deviceEpoch: 2,
        highestContiguousSample: 650,
        highestDeviceAcknowledgedSample: 650,
        acknowledgedAtMs: 1234,
        confidence: "device_ack",
        lastAckSequence: 4,
        stopped: true,
        stopReason: "confirmed_interruption",
      },
    },
  };
  const slices = [];
  const reconciliation = await buildPlaybackReconciliation(
    state,
    "utterance-1",
    "confirmed_interruption",
    {
      createSliceReference(request) {
        slices.push(request);
        return request.start === 0 ? "prefix-ref-1" : "unheard-ref-1";
      },
    },
  );
  eq(
    reconciliation,
    {
      utteranceId: "utterance-1",
      generationId: 3,
      highestContiguousSample: 650,
      confirmedThroughSample: 650,
      heardTextEnd: 10,
      prefixRef: "prefix-ref-1",
      unheardRef: "unheard-ref-1",
      confidence: "device_ack",
      reason: "confirmed_interruption",
    },
    "history repair references only the fully heard prefix and remainder",
  );
  eq(
    slices.map(({ start, end }) => [start, end]),
    [[0, 10], [10, 20]],
    "content store receives non-overlapping bounded slice requests",
  );

  const sanitized = sanitizeVoiceV3PlaybackAcknowledgement({
    ...emitted[1],
    transcript: "must be stripped",
    pcm: new Uint8Array([1, 2, 3]),
  });
  ok(
    sanitized &&
      !("transcript" in sanitized) &&
      !("pcm" in sanitized),
    "main sanitizer strips unknown content-bearing fields",
  );
  eq(
    sanitizeVoiceV3PlaybackAcknowledgement({
      ...emitted[1],
      acknowledgementSequence: -1,
    }),
    undefined,
    "invalid acknowledgment identity fails closed",
  );

  const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
  const preload = fs.readFileSync(path.join(ROOT, "src/preload.ts"), "utf8");
  const renderer = fs.readFileSync(
    path.join(ROOT, "src/notch-renderer/notch.tsx"),
    "utf8",
  );
  ok(
    main.includes("VOICE_V3_PLAYBACK_ACK") &&
      main.includes("sanitizeVoiceV3PlaybackAcknowledgement"),
    "main gates the narrow playback acknowledgment IPC",
  );
  ok(
    preload.includes("voiceV3PlaybackAck") &&
      renderer.includes("voiceV3PlaybackAck(metric.value)"),
    "renderer sends acknowledgments through a typed one-way preload method",
  );

  report("v3-heard-state");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
