const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { ChunkQueue } = loadTs("src/notch-renderer/voice/chunk-queue.ts");

const bytes = (n) => new Uint8Array(n).fill(7);
const c = (turnId, seq, final, size = 4) => ({
  turnId,
  seq,
  final,
  bytes: bytes(size),
  mime: "audio/wav",
});

// 1. In-order chunks queue and drain FIFO; done only after final drained.
{
  const q = new ChunkQueue();
  eq(q.push(c(1, 0, false)), "reset", "first chunk of a turn resets");
  eq(q.push(c(1, 1, false)), "queued", "second chunk queues");
  ok(q.next() !== null, "chunk 0 drains");
  ok(!q.isDone(), "not done — final unseen");
  eq(q.push(c(1, 2, true)), "queued", "final chunk queues");
  ok(q.next() !== null && q.next() !== null, "remaining drain");
  ok(q.next() === null, "empty after drain");
  ok(q.isDone(), "done after final drained");
}

// 2. Zero-length final marker: not enqueued as audio, but completes the turn.
{
  const q = new ChunkQueue();
  q.push(c(2, 0, false));
  q.push({ turnId: 2, seq: 1, final: true, bytes: new Uint8Array(0), mime: "" });
  ok(q.next() !== null, "audio chunk drains");
  ok(q.next() === null, "marker produced no audio");
  ok(q.isDone(), "marker completes the turn");
}

// 3. New turn resets; stale (older) turn chunks are dropped.
{
  const q = new ChunkQueue();
  q.push(c(3, 0, false));
  eq(q.push(c(4, 0, false)), "reset", "newer turn resets");
  eq(q.push(c(3, 1, true)), "stale", "older-turn chunk dropped");
  ok(q.next() !== null, "turn-4 chunk plays");
  ok(!q.isDone(), "stale final did not complete turn 4");
}

// 4. clear() empties everything.
{
  const q = new ChunkQueue();
  q.push(c(5, 0, true));
  q.clear();
  ok(q.next() === null, "cleared queue empty");
  ok(!q.isDone(), "cleared queue not done");
}

report("chunk-queue");
