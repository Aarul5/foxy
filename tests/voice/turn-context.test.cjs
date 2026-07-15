const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceTurnTracker } = loadTs(
  "src/main/agent/voice/turn-context.ts",
);

let now = 1000;
let trace = 0;
const tracker = new VoiceTurnTracker({
  now: () => now,
  newTraceId: () => `trace-${++trace}`,
});

const first = tracker.start("session-a");
eq(first.traceId, "trace-1", "trace id generated");
eq(first.turnId, 1, "turn ids start at one");
eq(first.generation, 0, "initial generation is zero");
eq(first.turnStartedAtMs, 1000, "latency origin recorded");
ok(tracker.isCurrent(first), "fresh context is current");

now = 1250;
const second = tracker.start("session-a", "capture-trace");
eq(second.turnId, 2, "turn ids are monotonic");
eq(second.traceId, "capture-trace", "capture trace propagates");

eq(tracker.interrupt(), 1, "interrupt advances generation");
ok(!tracker.isCurrent(first), "interrupt invalidates first context");
ok(!tracker.isCurrent(second), "interrupt invalidates every prior context");

const resumed = tracker.start("session-a");
eq(resumed.generation, 1, "new work uses the current generation");
ok(tracker.isCurrent(resumed), "new generation can proceed");

report("turn-context");
