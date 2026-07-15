const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { reduceVoiceEvent } = loadTs(
  "src/main/agent/voice/orchestration/reducer.ts",
);
const { initialVoiceDialogueState, VOICE_DIALOGUE_STATES } = loadTs(
  "src/main/agent/voice/orchestration/state.ts",
);

let seq = 0;
function event(kind, options = {}) {
  return {
    schemaVersion: 1,
    eventId: `event-${++seq}`,
    traceId: options.traceId || "trace-1",
    sessionId: options.sessionId || "session-1",
    turnId: options.turnId ?? 1,
    generation: options.generation ?? 0,
    seq,
    monotonicMs: seq,
    wallTime: new Date(0).toISOString(),
    producer: options.producer || "orchestrator",
    kind,
    privacy: options.privacy || "metadata",
    payload: options.payload || {},
  };
}

function apply(state, kind, options) {
  return reduceVoiceEvent(state, event(kind, options));
}

let state = initialVoiceDialogueState("session-1");
let result = apply(state, "turn.started");
eq(result.state.value, "listening", "turn start enters listening");
ok(result.effects.some((effect) => effect.type === "start_capture"), "listening starts capture");
state = result.state;
result = apply(state, "transcript.final", { payload: { transcript: "hello" } });
eq(result.state.value, "thinking", "final transcript enters thinking");
eq(result.effects.map((effect) => effect.type).slice(0, 2), ["stop_capture", "start_model"], "final stops capture then starts model");
state = result.state;
result = apply(state, "tool.started", { payload: { toolCallId: "tool-1" } });
eq(result.state.value, "executing_tool", "tool start enters executing_tool");
state = result.state;
result = apply(state, "tool.completed", { payload: { toolCallId: "tool-1" } });
eq(result.state.value, "thinking", "tool completion returns to thinking");
state = result.state;
result = apply(state, "speech.segment_planned", { payload: { segmentId: "segment-1" } });
eq(result.state.value, "speaking", "planned speech enters speaking");
state = result.state;
result = apply(state, "playback.completed", { payload: { followUp: true } });
eq(result.state.value, "listening", "playback completion opens follow-up listening");
ok(result.effects.some((effect) => effect.type === "open_follow_up"), "follow-up effect is explicit");
state = result.state;
result = apply(state, "vad.speech_ended");
eq(result.state.value, "idle", "empty follow-up returns idle");

state = initialVoiceDialogueState("session-1");
state = apply(state, "turn.started").state;
state = apply(state, "transcript.final", { payload: { transcript: "first" } }).state;
state = apply(state, "speech.segment_planned", { payload: { segmentId: "old" } }).state;
result = apply(state, "turn.interrupt_requested", { payload: { reason: "correction" } });
eq(result.state.value, "interrupted", "speaking interruption enters barrier state");
eq(result.effects.slice(0, 2).map((effect) => effect.type), ["flush_playback", "abort_generation"], "interruption flushes before abort effect");
state = result.state;
state = apply(state, "turn.started", { turnId: 2, generation: 1, traceId: "trace-2" }).state;
eq(state.value, "listening", "replacement turn starts from interrupted");
result = apply(state, "transcript.final", {
  turnId: 1,
  generation: 0,
  payload: { transcript: "late old final" },
});
eq(result.state.value, "listening", "late old final cannot change replacement state");
eq(result.effects[0].type, "drop_late_event", "late generation is explicitly dropped");

const invalid = apply(initialVoiceDialogueState("session-1"), "playback.started");
eq(invalid.state.value, "idle", "invalid transition returns safe idle");
eq(invalid.state.invalidTransitionCount, 1, "invalid transition metric increments");
eq(invalid.effects.map((effect) => effect.type), ["emit_state_violation", "abort_generation", "flush_playback"], "invalid transition emits violation and cleanup effects");

state = initialVoiceDialogueState("session-1");
state = apply(state, "turn.started").state;
state = apply(state, "transcript.final", { payload: { transcript: "run tool" } }).state;
state = apply(state, "tool.started", { payload: { toolCallId: "noncancel" } }).state;
state = apply(state, "turn.interrupt_requested").state;
result = apply(state, "tool.completed", { payload: { toolCallId: "noncancel", cancellable: false } });
eq(result.state.value, "interrupted", "non-cancellable old tool cannot leave interruption barrier");
eq(result.effects[0].type, "quarantine_tool_result", "non-cancellable result is quarantined");

// Seeded event fuzz: arbitrary event order must always yield one declared state,
// bounded history, and no throw even when violations force safe idle.
const kinds = [
  "turn.started", "transcript.partial", "transcript.final", "tool.started",
  "tool.completed", "speech.segment_planned", "playback.started",
  "playback.completed", "turn.interrupt_requested", "turn.cancelled",
  "model.failed", "audio.capture_failed", "response.delta",
];
let seed = 0x5f3759df;
state = initialVoiceDialogueState("session-1");
for (let i = 0; i < 500; i++) {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  const kind = kinds[seed % kinds.length];
  const fuzzed = apply(state, kind, {
    turnId: state.turnId || 1,
    generation: state.generation,
    payload: kind === "playback.completed" ? { followUp: !!(seed & 1) } : {},
  });
  state = fuzzed.state;
  ok(VOICE_DIALOGUE_STATES.includes(state.value), `fuzz event ${i} preserves exclusive state`);
  ok(state.history.length <= 64, `fuzz event ${i} preserves bounded history`);
}

report("state-reducer");
