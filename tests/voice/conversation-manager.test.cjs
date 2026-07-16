const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { ConversationManager } = loadTs(
  "src/main/agent/voice/orchestration/conversation-manager.ts",
);
const { ManagedVoiceSession } = loadTs(
  "src/main/agent/voice/orchestration/managed-voice-session.ts",
);

function createManager(overrides = {}) {
  let now = 100;
  let trace = 0;
  let event = 0;
  const states = [];
  const lifecycle = [];
  const flushes = [];
  const violations = [];
  const manager = new ConversationManager({
    sessionId: "session-1",
    now: () => ++now,
    monotonicNow: () => ++now,
    traceIdFactory: () => `trace-${++trace}`,
    eventIdFactory: () => `event-${++event}`,
    onStateChanged: (snapshot) => states.push(snapshot),
    onFlushPlayback: (request) => {
      lifecycle.push("flush");
      flushes.push(request);
    },
    onStateViolation: (snapshot, kind) => violations.push([snapshot.state, kind]),
    ...overrides,
  });
  return { manager, states, lifecycle, flushes, violations };
}

(async () => {
  const { manager, states, lifecycle, violations } = createManager();
  eq(manager.getSnapshot().state, "idle", "manager starts idle");
  eq(manager.getSnapshot().rendererState, "idle", "idle renderer mapping is available for rehydration");

  await manager.runLegacyTurn("what is next", undefined, async () => {
    eq(manager.getSnapshot().state, "thinking", "legacy turn runs only after final transcript reaches thinking");
    await manager.markSpeechPlanned("segment-1");
  });
  eq(manager.getSnapshot().state, "speaking", "planned legacy speech is authoritative speaking state");
  eq(states.map((state) => state.state).slice(0, 3), ["listening", "thinking", "speaking"], "manager emits required state sequence");
  eq(manager.getSnapshot().rendererState, "speaking", "authoritative speaking maps to renderer vocabulary");

  await manager.markPlaybackStarted("segment-1");
  eq(manager.getSnapshot().state, "speaking", "renderer playback acknowledgement is idempotent after speech planning");
  eq(manager.getSnapshot().invalidTransitionCount, 0, "duplicate playback start does not trip rollout safety");
  eq(violations, [], "healthy planned playback emits no state violation");

  await manager.markPlaybackCompleted(true);
  eq(manager.getSnapshot().state, "listening", "playback completion can open authoritative follow-up");
  eq(manager.getSnapshot().rendererState, "recording", "follow-up listening maps to renderer recording");

  const captureFixture = createManager();
  await captureFixture.manager.beginCapture("capture-trace-0001");
  eq(captureFixture.manager.getSnapshot().state, "listening", "first validated capture frame enters authoritative listening");
  eq(captureFixture.manager.getSnapshot().traceId, "capture-trace-0001", "capture and conversation share one trace identity");
  await captureFixture.manager.runLegacyTurn("captured question", undefined, async () => {
    eq(captureFixture.manager.getSnapshot().state, "thinking", "captured final transcript advances the existing turn");
    await captureFixture.manager.markSpeechPlanned("captured-answer");
  });
  eq(captureFixture.manager.getSnapshot().turnId, 1, "capture finalization does not create a duplicate turn");
  eq(captureFixture.violations, [], "valid capture lifecycle has no reducer violations");
  await captureFixture.manager.markPlaybackCompleted(false);
  await captureFixture.manager.beginCapture("capture-trace-0002");
  await captureFixture.manager.cancel("no-speech");
  eq(captureFixture.manager.getSnapshot().state, "idle", "cancelled capture returns authoritative state to idle");

  const replacementCapture = createManager();
  await replacementCapture.manager.runLegacyTurn("stale response", undefined, async () => {
    await replacementCapture.manager.markSpeechPlanned("stale-segment");
  });
  eq(replacementCapture.manager.getSnapshot().state, "speaking", "fixture reproduces lost playback acknowledgement");
  await replacementCapture.manager.beginCapture("replacement-trace-0001");
  eq(replacementCapture.manager.getSnapshot().state, "listening", "new capture replaces stale speaking state");
  eq(
    replacementCapture.flushes.at(-1),
    { preserveCapture: true, reason: "newer-turn" },
    "stale playback flush explicitly preserves the replacement microphone stream",
  );

  const explicitReplacement = createManager();
  await explicitReplacement.manager.runLegacyTurn("old answer", undefined, async () => {
    await explicitReplacement.manager.markSpeechPlanned("old-answer-segment");
  });
  await explicitReplacement.manager.interrupt("barge-in", { preserveCapture: true });
  eq(
    explicitReplacement.flushes.at(-1),
    { preserveCapture: true, reason: "barge-in" },
    "explicit barge-in flush preserves the already-opening replacement stream",
  );
  await explicitReplacement.manager.cancel("barge-in");
  eq(explicitReplacement.manager.getSnapshot().state, "idle", "replacement interruption barrier settles idle");

  const lostPlayback = createManager({ playbackStartTimeoutMs: 5 });
  await lostPlayback.manager.runLegacyTurn("lost audio IPC", undefined, async () => {
    await lostPlayback.manager.markSpeechPlanned("lost-segment");
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await lostPlayback.manager.whenIdle();
  eq(lostPlayback.manager.getSnapshot().state, "idle", "missing playback start acknowledgement cannot remain speaking forever");
  eq(
    lostPlayback.flushes.at(-1),
    { preserveCapture: false, reason: "playback-start-timeout" },
    "playback acknowledgement timeout performs a full stale-output cleanup",
  );

  await manager.runLegacyTurn("replacement question", undefined, async () => {
    await manager.markToolStarted("tool-1");
    eq(manager.getSnapshot().state, "executing_tool", "manager owns executing_tool state");
    await manager.markToolCompleted("tool-1");
    eq(manager.getSnapshot().state, "thinking", "tool completion returns to thinking");
    await manager.markSpeechPlanned("segment-2");
  });
  eq(manager.getSnapshot().state, "speaking", "replacement reaches speaking");
  ok(manager.getSnapshot().generation >= 1, "replacing active follow-up increments generation");

  const playbackChild = manager.getCancellationTree().createChild("playback");
  playbackChild.signal.addEventListener("abort", () => lifecycle.push("abort"));
  let legacyStopCalled = false;
  await manager.runLegacyTurn("stop", undefined, async () => {
    legacyStopCalled = true;
  });
  ok(legacyStopCalled, "spoken stop still delegates to legacy behavior adapter");
  eq(manager.getSnapshot().state, "idle", "spoken stop settles authoritative idle");
  eq(lifecycle.slice(-2), ["flush", "abort"], "manager flushes playback before cancellation callbacks");
  ok(playbackChild.signal.aborted, "spoken stop aborts playback scope");

  await manager.markSpeechPlanned("out-of-band");
  eq(manager.getSnapshot().state, "speaking", "out-of-band speech creates a synthetic authoritative turn");
  await manager.markPlaybackCompleted(false);
  eq(manager.getSnapshot().state, "idle", "out-of-band playback completion returns idle");

  await manager.markSpeechPlanned("locally-flushed");
  await manager.markPlaybackFlushed();
  eq(manager.getSnapshot().state, "idle", "renderer playback flush cannot leave authoritative state speaking");

  await manager.markToolCompleted("impossible-tool");
  eq(manager.getSnapshot().state, "idle", "invalid tool outcome returns safe idle");
  eq(manager.getSnapshot().invalidTransitionCount, 1, "manager surfaces reducer violation count");
  eq(violations, [["idle", "tool.completed"]], "manager reports state violation without payload content");

  const oldContext = {
    sessionId: "session-1",
    turnId: manager.getSnapshot().turnId,
    generation: manager.getSnapshot().generation - 1,
  };
  ok(!manager.getCancellationTree().acceptOutcome(oldContext, false), "late non-cancellable outcome is rejected");
  ok(manager.getCancellationTree().snapshot().quarantinedOutcomes >= 1, "late non-cancellable outcome is quarantined");

  // Compatibility facade: flag-off directly preserves legacy behavior and does
  // not mutate the manager; flag-on routes the same operation through it.
  const facadeFixture = createManager();
  const legacyCalls = [];
  const legacy = {
    render: (request) => legacyCalls.push(["render", request.id]),
    dismiss: (id) => legacyCalls.push(["dismiss", id]),
    handleUtterance: async (text, options) => {
      legacyCalls.push(["utterance", text, !!options?.outOfBand]);
      if (text === "enabled") await facadeFixture.manager.markSpeechPlanned("facade");
    },
  };
  let enabled = false;
  const facade = new ManagedVoiceSession(
    legacy,
    facadeFixture.manager,
    () => enabled,
  );
  facade.render({ id: "request-1", speakable: "hello" });
  facade.dismiss("request-1");
  await facade.handleUtterance("disabled", { outOfBand: true });
  eq(facadeFixture.manager.getSnapshot().state, "idle", "disabled facade leaves legacy orchestration untouched");
  enabled = true;
  await facade.handleUtterance("enabled");
  eq(facadeFixture.manager.getSnapshot().state, "speaking", "enabled facade routes through manager");
  eq(legacyCalls, [
    ["render", "request-1"],
    ["dismiss", "request-1"],
    ["utterance", "disabled", true],
    ["utterance", "enabled", false],
  ], "facade preserves render, dismiss, utterance, and out-of-band semantics");

  const beforeDispose = facadeFixture.manager.getCancellationTree().snapshot().generation;
  facadeFixture.manager.dispose();
  facadeFixture.manager.dispose();
  eq(
    facadeFixture.manager.getCancellationTree().snapshot().generation,
    beforeDispose + 1,
    "manager disposal is idempotent and cancels one generation",
  );

  report("conversation-manager");
})();
