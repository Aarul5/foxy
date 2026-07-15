const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { TurnCancellationTree } = loadTs(
  "src/main/agent/voice/orchestration/turn-cancellation.ts",
);

const tree = new TurnCancellationTree("session-1");
tree.setTurn(1);
const stt = tree.createChild("stt");
const model = tree.createChild("model");
const tool = tree.createChild("tool", "call-1");
eq(tree.snapshot().activeChildren, 3, "tree tracks child scopes");

let generationSeenByAbort = -1;
stt.signal.addEventListener("abort", () => {
  generationSeenByAbort = tree.snapshot().generation;
});
eq(tree.advance("barge-in"), 1, "advance increments generation");
eq(generationSeenByAbort, 1, "generation increments before abort callbacks run");
ok(stt.signal.aborted, "STT child aborts with root");
ok(model.signal.aborted, "model child aborts with root");
ok(tool.signal.aborted, "tool child aborts with root");
eq(tree.snapshot().activeChildren, 0, "old child scopes are cleared");

const tts = tree.createChild("tts");
ok(!tts.signal.aborted, "new generation receives fresh root scope");
const replacementTts = tree.createChild("tts");
ok(tts.signal.aborted, "replacing same child scope aborts old child");
ok(!replacementTts.signal.aborted, "replacement child remains active");
ok(tree.abortChild("tts", "default", "provider stopped"), "specific child can be aborted");
ok(replacementTts.signal.aborted, "specific abort reaches child");
eq(tree.abortChild("tts"), false, "already removed child is idempotent");

const current = { sessionId: "session-1", turnId: 1, generation: 1 };
ok(tree.isCurrent(current), "matching context is current");
ok(tree.acceptOutcome(current, true), "current cancellable outcome is accepted");
ok(!tree.acceptOutcome({ ...current, generation: 0 }, true), "late cancellable outcome is dropped");
ok(!tree.acceptOutcome({ ...current, generation: 0 }, false), "late non-cancellable outcome is quarantined");
eq(tree.snapshot().quarantinedOutcomes, 1, "quarantined outcome metric increments");
ok(!tree.isCurrent({ ...current, sessionId: "other" }), "wrong session is never current");
ok(!tree.isCurrent({ ...current, turnId: 2 }), "wrong turn is never current");

let threw = false;
try { tree.setTurn(1); } catch { threw = true; }
ok(threw, "turn ids must increase");
tree.setTurn(2);
eq(tree.snapshot().turnId, 2, "next turn is accepted");
threw = false;
try { tree.createChild("tool", "../escape"); } catch { threw = true; }
ok(threw, "child id rejects traversal");

const playback = tree.createChild("playback");
tree.dispose();
ok(playback.signal.aborted, "dispose aborts active children");
eq(tree.snapshot().generation, 2, "dispose advances generation");
threw = false;
try { tree.createChild("stt"); } catch { threw = true; }
ok(threw, "disposed tree cannot create new work");
tree.dispose();
eq(tree.snapshot().generation, 2, "dispose is idempotent");

report("turn-cancellation");
