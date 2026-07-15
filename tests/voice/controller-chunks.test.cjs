const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceController } = loadTs("src/notch-renderer/voice/controller.ts");

const chunk = (turnId, seq, final, outOfBand = false, size = 4) => ({
  bytes: new Uint8Array(size),
  mime: "audio/wav",
  turnId,
  seq,
  final,
  outOfBand,
});

function mk() {
  const calls = { chunks: [], speak: [], cancel: 0, playback: [] };
  let allDone = null;
  const c = new VoiceController({
    recorder: { start: async () => {}, stop: () => new Float32Array([0.1]) },
    tts: {
      speak: (t) => calls.speak.push(t),
      playChunk: (p, onAllDone) => {
        calls.chunks.push(p);
        allDone = onAllDone;
      },
      cancel: () => calls.cancel++,
    },
    sendAudio: () => {},
    abort: () => {},
    reportPlayback: (event) => calls.playback.push(event),
    setState: () => {},
  });
  return { c, calls, fireAllDone: () => allDone && allDone() };
}

// 1. Push-to-talk turn: thinking → chunks play → final done → idle.
{
  const { c, calls, fireAllDone } = mk();
  c.toggle(); // recording
  c.toggle(); // thinking (has audio)
  c.onPlayChunk(chunk(1, 0, false));
  eq(c.getState(), "speaking", "first chunk → speaking");
  c.onPlayChunk(chunk(1, 1, true));
  eq(calls.chunks.length, 2, "both chunks forwarded");
  fireAllDone();
  eq(c.getState(), "idle", "final drained → idle");
  eq(
    calls.playback.map((event) => event.type),
    ["started", "completed"],
    "renderer acknowledges playback start and completion",
  );
}

// 2. Idle barge-in guard preserved: idle + no outOfBand → dropped.
{
  const { c, calls } = mk();
  c.onPlayChunk(chunk(2, 0, false));
  eq(calls.chunks.length, 0, "idle chunk without oob dropped");
  ok(calls.cancel >= 1, "stray audio cancelled");
}

// 3. Out-of-band (Testing tab) plays from idle.
{
  const { c, calls, fireAllDone } = mk();
  c.onPlayChunk(chunk(3, 0, false, true));
  eq(c.getState(), "speaking", "oob chunk speaks from idle");
  c.onPlayChunk(chunk(3, 1, true, true));
  fireAllDone();
  eq(c.getState(), "idle", "oob turn completes to idle");
}

// 4. Wake ack with thenRecord: when the clip FINISHES, the mic opens —
//    event-driven, no timer race (regression: 700ms toggle landed mid-clip
//    and cancelled the ack instead of recording).
{
  const { c, calls, fireAllDone } = mk();
  c.onPlayChunk({ ...chunk(9, 0, true, true), thenRecord: true });
  eq(c.getState(), "speaking", "ack plays first");
  fireAllDone();
  eq(c.getState(), "recording", "mic opens when the ack ends");
}

// 5. Cancel during the ack (tap) → no recording afterwards.
{
  const { c, calls, fireAllDone } = mk();
  c.onPlayChunk({ ...chunk(10, 0, true, true), thenRecord: true });
  c.toggle(); // barge-in while the ack is speaking
  eq(c.getState(), "idle", "cancel wins");
  fireAllDone(); // stale onAllDone from the cancelled clip
  eq(c.getState(), "idle", "no ghost recording after cancel");
  ok(calls.playback.some((event) => event.type === "flushed"), "cancel reports deterministic playback flush");
}

// 6. Stop-speaking from main during the ack also clears the pending record.
{
  const { c, fireAllDone } = mk();
  c.onPlayChunk({ ...chunk(11, 0, true, true), thenRecord: true });
  c.onStopSpeaking();
  fireAllDone();
  eq(c.getState(), "idle", "stop clears the then-record intent");
}

report("controller-chunks");
