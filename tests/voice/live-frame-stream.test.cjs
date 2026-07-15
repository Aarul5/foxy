const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { LiveVoiceFrameStream } = loadTs(
  "src/main/agent/voice/audio/live-frame-stream.ts",
);

const frame = (sequence) => ({
  sequence,
  timestampMs: sequence * 20,
  durationMs: 20,
  sampleRate: 16_000,
  channels: 1,
  encoding: "pcm_f32le",
  data: new Uint8Array(1_280).fill(sequence),
});

(async () => {
  const stream = new LiveVoiceFrameStream({ maxFrames: 2, maxBytes: 2_560 });
  ok(stream.push(frame(0)), "first live frame is queued");
  ok(stream.push(frame(1)), "second live frame is queued");
  eq(stream.push(frame(2)), false, "live frame capacity is bounded");
  eq(stream.stats().droppedFrames, 1, "capacity drop is observable");
  const iterator = stream[Symbol.asyncIterator]();
  eq((await iterator.next()).value.sequence, 0, "consumer receives FIFO frame zero");
  ok(stream.push(frame(3)), "consumer drain restores queue capacity");
  eq((await iterator.next()).value.sequence, 1, "consumer receives FIFO frame one");
  eq((await iterator.next()).value.sequence, 3, "consumer receives later accepted frame");
  stream.close();
  ok((await iterator.next()).done, "closed stream finishes after draining");
  eq(stream.push(frame(4)), false, "closed stream rejects late frames");

  const failed = new LiveVoiceFrameStream();
  const waiting = failed[Symbol.asyncIterator]().next().catch((error) => error);
  failed.fail(new Error("synthetic input failure"));
  eq((await waiting).message, "synthetic input failure", "waiting consumer sees typed failure");

  const returned = new LiveVoiceFrameStream();
  returned.push(frame(0));
  const returnedIterator = returned[Symbol.asyncIterator]();
  await returnedIterator.return();
  eq(returned.stats().queuedBytes, 0, "consumer cancellation releases buffered audio");

  report("live-frame-stream");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
