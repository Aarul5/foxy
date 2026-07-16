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

// 5. A higher generation of the same turn resets; old-generation chunks stay
//    stale and cannot revive playback after barge-in.
{
  const q = new ChunkQueue();
  q.push({ ...c(6, 0, false), generation: 2 });
  eq(
    q.push({ ...c(6, 0, false), generation: 3 }),
    "reset",
    "new generation resets the same turn",
  );
  eq(
    q.push({ ...c(6, 1, true), generation: 2 }),
    "stale",
    "older generation cannot finish newer playback",
  );
}

// 6. clear() is also an invalidation barrier for late out-of-band chunks.
{
  const q = new ChunkQueue();
  q.push({ ...c(7, 0, false), generation: 4 });
  q.clear();
  eq(
    q.push({ ...c(7, 1, true), generation: 4 }),
    "stale",
    "cancelled generation remains stale after clear",
  );
  eq(
    q.push({ ...c(8, 0, false), generation: 0 }),
    "reset",
    "a newer turn can proceed after cancellation",
  );
}

// 7. Duplicate segments and unseen out-of-order frames cannot repeat speech.
{
  const q = new ChunkQueue();
  const first = { ...c(9, 2, false), segmentId: "seg-a", segmentSequence: 0 };
  q.push(first);
  eq(q.push(first), "duplicate", "duplicate normalized segment is suppressed");
  eq(
    q.push({ ...c(9, 1, false), segmentId: "seg-b", segmentSequence: 0 }),
    "stale",
    "out-of-order unseen frame is suppressed",
  );
}

report("chunk-queue");
