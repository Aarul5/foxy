const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { startUnifiedSpeechTurn } = loadTs(
  "src/main/agent/voice/unified-speech-pipeline.ts",
);

const context = {
  traceId: "unified-trace-0001",
  sessionId: "voice-local",
  turnId: 22,
  generation: 4,
  turnStartedAtMs: 100,
};
const frame = (segmentId, sequence = 0, final = true) => ({
  type: "audio",
  context,
  segmentId,
  sequence,
  timestampMs: 200,
  durationMs: 120,
  sampleRate: 24_000,
  channels: 1,
  encoding: "wav",
  data: new Uint8Array([1, 2, 3]),
  final,
});

(async () => {
  const sent = [];
  const synth = [];
  const turn = startUnifiedSpeechTurn(
    {
      synthesizeSegment: async function* (text, segmentId, tone) {
        synth.push({ text, segmentId, tone });
        yield frame(segmentId);
      },
      send: (payload) => sent.push(payload),
      ackFrame: () => null,
      shouldPlayAck: () => false,
      now: () => 300,
    },
    { context, outOfBand: false, micAfter: true },
  );
  turn.feed("[tone:calm] First sentence. Second sentence!", 0);
  const result = await turn.finish();
  eq(synth.map((value) => value.text), ["First sentence.", "Second sentence!"], "segments synthesize sequentially");
  ok(synth.every((value) => value.tone === "calm"), "tone is provider-neutral metadata");
  eq(sent.filter((value) => value.bytes.length).length, 2, "normalized audio frames are forwarded");
  ok(sent.slice(0, -1).every((value) => !value.final && value.segmentFinal), "segment final is distinct from turn final");
  ok(sent.at(-1).final && sent.at(-1).thenRecord, "turn completion carries follow-up intent");
  ok(sent.every((value, index) => value.seq === index), "turn sequence is monotonic");
  eq(result.confirm, null, "ordinary speech has no confirmation");

  const ackSent = [];
  const ackTurn = startUnifiedSpeechTurn(
    {
      synthesizeSegment: async function* () {},
      send: (payload) => ackSent.push(payload),
      shouldPlayAck: () => true,
      ackDelayMs: 1,
      ackFrame: () => ({
        bytes: new Uint8Array([9]), mime: "audio/wav", encoding: "wav",
        sampleRate: 24_000, channels: 1, durationMs: 50, timestampMs: 0,
        segmentId: "ack", segmentSequence: 0, segmentFinal: true,
      }),
    },
    { context: { ...context, turnId: 23 }, outOfBand: true },
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  ackTurn.abort();
  eq(ackSent.length, 1, "predicted-slow path emits one acknowledgement");

  let release;
  const cancelledSent = [];
  const cancelledTurn = startUnifiedSpeechTurn(
    {
      synthesizeSegment: async function* (text, segmentId, tone, signal) {
        await new Promise((resolve) => (release = resolve));
        if (!signal.aborted) yield frame(segmentId);
      },
      send: (payload) => cancelledSent.push(payload),
      ackFrame: () => null,
      shouldPlayAck: () => false,
    },
    { context: { ...context, turnId: 24 }, outOfBand: false },
  );
  cancelledTurn.feed("Cancel this sentence.", 0);
  const finishing = cancelledTurn.finish();
  await Promise.resolve();
  cancelledTurn.abort();
  release();
  await finishing;
  eq(cancelledSent, [], "abort before first provider frame suppresses late audio and marker");

  report("unified-speech-pipeline");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
