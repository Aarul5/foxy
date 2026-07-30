const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { BoundedWebAudioSpeaker } = loadTs(
  "src/notch-renderer/voice/bounded-speaker.ts",
);

const flushTasks = () => new Promise((resolve) => setTimeout(resolve, 0));
function fakeContext(options = {}) {
  const sources = [];
  const gains = [];
  let decodeCalls = 0;
  let resolveDecode;
  const context = {
    currentTime: 1,
    destination: {},
    state: "running",
    resume: async () => {},
    decodeAudioData: async () => {
      decodeCalls++;
      if (options.deferred) await new Promise((resolve) => (resolveDecode = resolve));
      return {
        duration: 0.12,
        numberOfChannels: 1,
        length: 4,
        getChannelData: () => new Float32Array([0.1, -0.1, 0.1, -0.1]),
      };
    },
    createBuffer: (channels, length, sampleRate) => {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        duration: length / sampleRate,
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData: (channel) => data[channel],
      };
    },
    createBufferSource: () => {
      const source = {
        buffer: null,
        onended: null,
        startAt: null,
        stopped: false,
        connect: () => {},
        start(time) {
          this.startAt = time;
        },
        stop() {
          this.stopped = true;
        },
        end() {
          this.onended?.();
        },
      };
      sources.push(source);
      return source;
    },
    createGain: () => {
      const calls = [];
      const gain = {
        gain: {
          setValueAtTime: (value, time) => calls.push(["set", value, time]),
          linearRampToValueAtTime: (value, time) => calls.push(["ramp", value, time]),
        },
        connect: () => {},
        calls,
      };
      gains.push(gain);
      return gain;
    },
  };
  return {
    context,
    sources,
    gains,
    get decodeCalls() { return decodeCalls; },
    releaseDecode: () => resolveDecode?.(),
  };
}

const chunk = (turnId, seq, final = false, overrides = {}) => ({
  turnId,
  generation: 1,
  seq,
  final,
  bytes: final ? new Uint8Array(0) : new Uint8Array([1, 2, 3]),
  mime: final ? "" : "audio/wav",
  encoding: "wav",
  segmentId: final ? `done-${turnId}` : `segment-${turnId}-${seq}`,
  segmentSequence: 0,
  segmentFinal: !final,
  ...overrides,
});

(async () => {
  const fake = fakeContext();
  let firstAudible = 0;
  let completed = 0;
  const references = [];
  const speaker = new BoundedWebAudioSpeaker({
    contextFactory: () => fake.context,
    lowWaterMs: 20,
    crossfadeMs: 10,
    setTimer: (fn) => { fn(); return 1; },
    clearTimer: () => {},
  });
  const callbacks = {
    onFirstAudible: () => firstAudible++,
    onComplete: () => completed++,
    onRenderReference: (value) => references.push(value),
  };
  eq(speaker.enqueue(chunk(1, 0), callbacks), "reset", "first normalized frame resets speaker turn");
  speaker.enqueue(chunk(1, 1), callbacks);
  speaker.enqueue(chunk(1, 2, true), callbacks);
  await flushTasks();
  eq(fake.decodeCalls, 2, "speaker decodes frames sequentially off the Audio element path");
  eq(fake.sources.length, 2, "both decoded frames are scheduled");
  ok(fake.sources[1].startAt >= fake.sources[0].startAt, "scheduled playback order is monotonic");
  ok(fake.gains.every((gain) => gain.calls.some((call) => call[0] === "ramp")), "crossfade envelopes are scheduled");
  eq(firstAudible, 1, "first audible is reported exactly once");
  eq(references.length, 2, "render reference is emitted per scheduled frame");
  speaker.setDucked(true);
  ok(
    fake.gains.some((gain) =>
      gain.calls.some((call) => call[0] === "set" && call[1] === 0.18),
    ),
    "duplex duck applies an immediate bounded gain target",
  );
  speaker.setDucked(false);
  ok(
    fake.gains.some((gain) =>
      gain.calls.some((call) => call[0] === "set" && call[1] === 1),
    ),
    "duck release restores scheduled playback gain",
  );
  fake.sources[0].end();
  fake.sources[1].end();
  eq(completed, 1, "completion waits for final marker and audible drain");

  const beforeDuplicate = fake.decodeCalls;
  eq(speaker.enqueue(chunk(2, 0), callbacks), "reset", "new turn resets old generation");
  eq(speaker.enqueue(chunk(2, 0), callbacks), "duplicate", "duplicate segment is suppressed");
  await flushTasks();
  eq(fake.decodeCalls, beforeDuplicate + 1, "duplicate segment is never decoded twice");
  const metrics = speaker.flush();
  ok(fake.sources.at(-1).stopped, "flush synchronously stops scheduled audio");
  eq(metrics.activeSources, 0, "flush acknowledgement reports no active sources");
  eq(metrics.flushCount, 1, "flush count is observable");

  const bounded = new BoundedWebAudioSpeaker({ contextFactory: () => fake.context, maxQueuedBytes: 65_536 });
  eq(
    bounded.enqueue(chunk(3, 0, false, { bytes: new Uint8Array(70_000) })),
    "capacity",
    "speaker rejects encoded audio above bounded capacity",
  );
  eq(bounded.metrics().droppedForCapacity, 1, "speaker capacity pressure is observable");

  const deferred = fakeContext({ deferred: true });
  let lateAudible = 0;
  const abortSpeaker = new BoundedWebAudioSpeaker({ contextFactory: () => deferred.context });
  abortSpeaker.enqueue(chunk(4, 0), { onFirstAudible: () => lateAudible++ });
  await flushTasks();
  abortSpeaker.flush();
  deferred.releaseDecode();
  await flushTasks();
  eq(deferred.sources.length, 0, "abort during decode prevents source scheduling");
  eq(lateAudible, 0, "abort before first audible suppresses late callback");

  const unsupported = fakeContext();
  let category;
  const unsupportedSpeaker = new BoundedWebAudioSpeaker({ contextFactory: () => unsupported.context });
  unsupportedSpeaker.enqueue(chunk(5, 0, false, { encoding: "opus" }), {
    onDecodeError: (value) => (category = value),
  });
  await flushTasks();
  eq(category, "unsupported-encoding", "unsupported encoding fails with a typed category");

  const pcm = fakeContext();
  const pcmSpeaker = new BoundedWebAudioSpeaker({
    contextFactory: () => pcm.context,
    setTimer: (fn) => { fn(); return 1; },
    clearTimer: () => {},
  });
  pcmSpeaker.enqueue(chunk(6, 0, false, {
    encoding: "pcm_s16le",
    mime: "audio/pcm",
    sampleRate: 24_000,
    channels: 1,
    bytes: new Uint8Array([0xff, 0x7f, 0x00, 0x80]),
  }));
  await flushTasks();
  eq(pcm.decodeCalls, 0, "raw PCM bypasses compressed decodeAudioData");
  eq(pcm.sources.length, 1, "aligned PCM is converted to a schedulable AudioBuffer");
  ok(pcm.sources[0].buffer.duration > 0, "PCM buffer carries deterministic duration");

  const acknowledged = fakeContext();
  const acknowledgements = [];
  const acknowledgedSpeaker = new BoundedWebAudioSpeaker({
    contextFactory: () => acknowledged.context,
    lowWaterMs: 0,
    setTimer: (fn) => { fn(); return 1; },
    clearTimer: () => {},
    setProgressInterval: () => 1,
    clearProgressInterval: () => {},
  });
  const v3Identity = {
    sessionId: "session-speaker-1",
    turnId: "turn-1",
    generationId: 1,
    utteranceId: "utterance-1",
    chunkSequence: 0,
    sourceSampleRate: 24_000,
    sourceSampleStart: 0,
    sourceSampleCount: 2_880,
    contentHash: "c".repeat(64),
    deviceEpoch: 2,
  };
  const ackCallbacks = {
    onPlaybackAcknowledgement: (value) => acknowledgements.push(value),
  };
  acknowledgedSpeaker.enqueue(
    chunk(7, 0, false, { v3Identity }),
    ackCallbacks,
  );
  acknowledgedSpeaker.enqueue(chunk(7, 1, true), ackCallbacks);
  await flushTasks();
  acknowledged.context.currentTime = 1.2;
  acknowledged.sources[0].end();
  eq(
    acknowledgements.map((item) => item.type),
    ["started", "progress", "stopped"],
    "speaker reports start, monotonic sample progress, and final stop",
  );
  eq(
    acknowledgements.at(-1).highestContiguousSample,
    2_880,
    "natural source completion acknowledges the exact source range",
  );

  report("bounded-speaker");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
