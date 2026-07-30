const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  materializeSessionEvent,
} = loadTs("src/main/agent/session-v3/events.ts");
const {
  SESSION_COMMAND_SCHEMA_VERSION,
} = loadTs("src/main/agent/session-v3/commands.ts");
const {
  initialSessionProjection,
} = loadTs("src/main/agent/session-v3/state.ts");
const {
  projectSessionEvent,
  replaySessionEvents,
} = loadTs("src/main/agent/session-v3/projector.ts");
const {
  decideSessionCommand,
} = loadTs("src/main/agent/session-v3/decider.ts");

const SESSION_ID = "session-1";
const POLICY = "policy-v1";
let commandSequence = 0;
let eventSequence = 0;
let monotonicMs = 0;

function command(kind, payload, options = {}) {
  commandSequence += 1;
  monotonicMs += 10;
  return {
    schemaVersion: SESSION_COMMAND_SCHEMA_VERSION,
    commandId: `command-${commandSequence}`,
    sessionId: SESSION_ID,
    traceId: options.traceId || "trace-1",
    policyVersion: POLICY,
    actor: options.actor || "session",
    kind,
    expectedOffset: options.expectedOffset,
    observedGenerationId: options.observedGenerationId,
    monotonicMs,
    occurredAt: 1_700_000_000_000 + monotonicMs,
    payload,
  };
}

function commitDecision(state, cmd, eventLog) {
  const decision = decideSessionCommand(state, cmd);
  if (!decision.accepted) return { state, decision };
  let projected = state;
  decision.events.forEach((proposal, index) => {
    eventSequence += 1;
    const event = materializeSessionEvent({
      eventId: `event-${eventSequence}`,
      sessionId: SESSION_ID,
      sessionOffset: projected.lastOffset + 1,
      idempotencyKey: `${cmd.commandId}:${index}`,
      traceId: cmd.traceId,
      policyVersion: cmd.policyVersion,
      monotonicMs: cmd.monotonicMs,
      occurredAt: cmd.occurredAt,
      proposal,
    });
    eventLog.push(event);
    projected = projectSessionEvent(projected, event);
  });
  return { state: projected, decision };
}

function mustCommit(state, cmd, log) {
  const result = commitDecision(state, cmd, log);
  ok(result.decision.accepted, `${cmd.kind} is accepted`);
  return result;
}

function route(kind, scope) {
  return {
    routeId: `route-${kind}-${scope}`,
    pinKey: `pin-${kind}-${scope}`,
    kind,
    providerId: `${kind}-provider`,
    locality: "local",
    policyHash: "b".repeat(64),
  };
}

const eventLog = [];
let state = initialSessionProjection(SESSION_ID);

let result = mustCommit(
  state,
  command("session.open", {
    privacyMode: "engaged",
    listeningMode: "continuous",
  }),
  eventLog,
);
state = result.state;
eq(state.lifecycle, "open", "session opens in continuous engaged mode");
eq(
  result.decision.effects.map((effect) => effect.kind),
  ["device.start_capture"],
  "engaged session requests continuous capture",
);

state = mustCommit(
  state,
  command(
    "capture.started",
    { deviceEpoch: 1, sourceSample: 0 },
    { actor: "renderer" },
  ),
  eventLog,
).state;
eq(state.capture, "live", "capture acknowledgment is authoritative");

state = mustCommit(
  state,
  command(
    "speech.candidate.start",
    {
      candidateId: "candidate-1",
      deviceEpoch: 1,
      sourceSample: 100,
      echoRisk: "low",
    },
    { actor: "vad" },
  ),
  eventLog,
).state;
eq(state.floor, "user", "near-end speech takes user floor while idle");

result = mustCommit(
  state,
  command(
    "asr.start",
    {
      requestId: "asr-request-1",
      candidateId: "candidate-1",
      inputRef: "audio-range:candidate-1",
      route: route("asr", "candidate-1"),
    },
    { actor: "session" },
  ),
  eventLog,
);
state = result.state;
eq(
  result.decision.effects.map((effect) => effect.kind),
  ["provider.asr.start"],
  "ASR is issued only after its route and request become authoritative",
);
state = mustCommit(
  state,
  command(
    "provider.output",
    {
      requestId: "asr-request-1",
      routeId: "route-asr-candidate-1",
      outputKind: "asr_revision",
      sequence: 0,
      resultRef: "asr-revision-1",
      final: true,
      stability: 0.93,
      incompletePhrase: false,
      language: "en",
    },
    { actor: "asr" },
  ),
  eventLog,
).state;
eq(
  state.providerRequests["asr-request-1"].status,
  "completed",
  "final ASR output terminates its durable request",
);

state = mustCommit(
  state,
  command(
    "endpoint.candidate",
    {
      candidateId: "candidate-1",
      transcriptRevisionId: "revision-1",
      confidence: 0.91,
    },
    { actor: "turn_detector" },
  ),
  eventLog,
).state;
state = mustCommit(
  state,
  command(
    "endpoint.commit",
    {
      candidateId: "candidate-1",
      turnId: "turn-1",
      transcriptRevisionId: "revision-1",
      contentRef: "content:turn-1",
    },
    { actor: "turn_detector" },
  ),
  eventLog,
).state;
eq(state.turn.phase, "committed", "semantic endpoint commits one user turn");
eq(state.turn.contentRef, "content:turn-1", "projection stores a content reference");
eq(state.turn.intent.status, "pending", "committed turn waits for intent adjudication");

const unsafeIntent = commitDecision(
  state,
  command(
    "intent.adjudicate",
    {
      turnId: "turn-1",
      decisionId: "decision-unsafe",
      classification: "conversation",
      confidence: 0.6,
      reason: "weak_command_evidence",
      explicitCommand: false,
      actionPermission: "candidate_only",
    },
    { actor: "turn_detector" },
  ),
  eventLog,
);
eq(
  [unsafeIntent.decision.accepted, unsafeIntent.decision.reason],
  [false, "unsafe_action_permission"],
  "actor rejects action-candidate permission without explicit high-confidence intent",
);

result = mustCommit(
  state,
  command(
    "intent.adjudicate",
    {
      turnId: "turn-1",
      decisionId: "decision-1",
      classification: "conversation",
      confidence: 0.94,
      reason: "engaged_explicit_command",
      explicitCommand: true,
      actionPermission: "candidate_only",
    },
    { actor: "turn_detector" },
  ),
  eventLog,
);
state = result.state;
eq(state.turn.intent.status, "adjudicated", "intent decision is authoritative state");
eq(
  state.turn.intent.actionPermission,
  "candidate_only",
  "an explicit command permits only a later bounded action candidate",
);

result = mustCommit(
  state,
  command("generation.start", {
    turnId: "turn-1",
    requestId: "model-request-1",
    contextRef: "context:turn-1",
    route: route("model", "turn-1"),
  }),
  eventLog,
);
state = result.state;
eq(state.generation.currentId, 0, "first response uses generation zero");
eq(state.generation.status, "active", "response generation is active");
eq(
  result.decision.effects.map((effect) => effect.kind),
  ["provider.model.start"],
  "generation event precedes the model effect proposal",
);
eq(
  state.providerRoutes["route-model-turn-1"].providerId,
  "model-provider",
  "provider route is durably pinned before the effect",
);
eq(
  state.providerRequests["model-request-1"].status,
  "requested",
  "model request is authoritative session state",
);

state = mustCommit(
  state,
  command(
    "provider.output",
    {
      requestId: "model-request-1",
      routeId: "route-model-turn-1",
      outputKind: "model_delta",
      sequence: 0,
      resultRef: "model-result-1",
      final: false,
    },
    { actor: "model", observedGenerationId: 0 },
  ),
  eventLog,
).state;
eq(
  state.providerRequests["model-request-1"].status,
  "streaming",
  "accepted provider output advances durable request state",
);
const wrongProviderActor = commitDecision(
  state,
  command(
    "provider.output",
    {
      requestId: "model-request-1",
      routeId: "route-model-turn-1",
      outputKind: "model_delta",
      sequence: 1,
      resultRef: "model-result-wrong-actor",
      final: false,
    },
    { actor: "renderer", observedGenerationId: 0 },
  ),
  eventLog,
);
eq(
  [wrongProviderActor.decision.accepted, wrongProviderActor.decision.reason],
  [false, "provider_actor_mismatch"],
  "only the pinned provider actor can report request output",
);

result = mustCommit(
  state,
  command(
    "utterance.plan",
    {
      turnId: "turn-1",
      utteranceId: "utterance-1",
      generationId: 0,
      textRef: "text:utterance-1",
      textHash: "a".repeat(64),
      textLength: 20,
      totalSamples: 1_000,
      requestId: "tts-request-1",
      route: route("tts", "utterance-1"),
    },
    { actor: "tts", observedGenerationId: 0 },
  ),
  eventLog,
);
state = result.state;
eq(
  result.decision.effects.map((effect) => effect.kind),
  ["provider.tts.start"],
  "planned utterance launches only its pinned TTS request",
);
state = mustCommit(
  state,
  command(
    "utterance.align",
    {
      utteranceId: "utterance-1",
      generationId: 0,
      alignmentId: "alignment-1",
      precision: "exact",
      segments: [
        { textStart: 0, textEnd: 10, sampleStart: 0, sampleEnd: 500 },
        {
          textStart: 10,
          textEnd: 20,
          sampleStart: 500,
          sampleEnd: 1_000,
        },
      ],
    },
    { actor: "tts", observedGenerationId: 0 },
  ),
  eventLog,
).state;
state = mustCommit(
  state,
  command(
    "audio.schedule",
    {
      utteranceId: "utterance-1",
      generationId: 0,
      chunkSequence: 0,
      sourceSampleRate: 24_000,
      sourceSampleStart: 0,
      sourceSampleCount: 1_000,
      contentHash: "c".repeat(64),
    },
    { actor: "tts", observedGenerationId: 0 },
  ),
  eventLog,
).state;
state = mustCommit(
  state,
  command(
    "playback.started",
    {
      utteranceId: "utterance-1",
      generationId: 0,
      deviceEpoch: 1,
      sourceSample: 0,
      ackSequence: 0,
      chunkSequence: 0,
      contentHash: "c".repeat(64),
      confidence: "scheduler_estimate",
    },
    { actor: "speaker", observedGenerationId: 0 },
  ),
  eventLog,
).state;
state = mustCommit(
  state,
  command(
    "playback.progress",
    {
      utteranceId: "utterance-1",
      generationId: 0,
      deviceEpoch: 1,
      highestContiguousSample: 400,
      ackSequence: 1,
      chunkSequence: 0,
      contentHash: "c".repeat(64),
      confidence: "device_ack",
    },
    { actor: "speaker", observedGenerationId: 0 },
  ),
  eventLog,
).state;
eq(
  state.heardByUtterance["utterance-1"].highestContiguousSample,
  400,
  "actual device acknowledgment establishes heard state",
);
const wrongPlaybackHash = commitDecision(
  state,
  command(
    "playback.progress",
    {
      utteranceId: "utterance-1",
      generationId: 0,
      deviceEpoch: 1,
      highestContiguousSample: 450,
      ackSequence: 2,
      chunkSequence: 0,
      contentHash: "d".repeat(64),
      confidence: "device_ack",
    },
    { actor: "speaker", observedGenerationId: 0 },
  ),
  eventLog,
);
eq(
  [wrongPlaybackHash.decision.accepted, wrongPlaybackHash.decision.reason],
  [false, "playback_schedule_mismatch"],
  "speaker acknowledgment hash must match scheduled audio",
);
const regressedPlayback = commitDecision(
  state,
  command(
    "playback.progress",
    {
      utteranceId: "utterance-1",
      generationId: 0,
      deviceEpoch: 1,
      highestContiguousSample: 399,
      ackSequence: 2,
      chunkSequence: 0,
      contentHash: "c".repeat(64),
      confidence: "device_ack",
    },
    { actor: "speaker", observedGenerationId: 0 },
  ),
  eventLog,
);
eq(
  [regressedPlayback.decision.accepted, regressedPlayback.decision.reason],
  [false, "playback_progress_regressed"],
  "speaker acknowledgment sample progress cannot regress",
);

state = mustCommit(
  state,
  command(
    "speech.candidate.start",
    {
      candidateId: "candidate-backchannel",
      deviceEpoch: 1,
      sourceSample: 500,
      echoRisk: "uncertain",
    },
    { actor: "vad", observedGenerationId: 0 },
  ),
  eventLog,
).state;
eq(state.floor, "shared", "overlap is provisional while assistant speaks");
result = mustCommit(
  state,
  command(
    "overlap.classify",
    {
      candidateId: "candidate-backchannel",
      classification: "backchannel",
      reason: "short_nonlexical_no_continuation",
    },
    { actor: "turn_detector", observedGenerationId: 0 },
  ),
  eventLog,
);
state = result.state;
eq(state.generation.currentId, 0, "backchannel does not advance generation");
eq(state.generation.status, "active", "backchannel does not cancel response");
eq(state.turn.activeTurnId, "turn-1", "backchannel does not create a turn");
eq(
  result.decision.events.map((item) => item.kind),
  ["interruption.backchannel"],
  "backchannel has one classification event",
);
eq(
  result.decision.effects.map((item) => item.kind),
  ["speaker.resume"],
  "provisional duck can resume after backchannel classification",
);

state = mustCommit(
  state,
  command(
    "speech.candidate.start",
    {
      candidateId: "candidate-interrupt",
      deviceEpoch: 1,
      sourceSample: 600,
      echoRisk: "low",
    },
    { actor: "vad", observedGenerationId: 0 },
  ),
  eventLog,
).state;
result = mustCommit(
  state,
  command(
    "overlap.classify",
    {
      candidateId: "candidate-interrupt",
      classification: "interruption",
      reason: "continued_correction_clause",
    },
    { actor: "turn_detector", observedGenerationId: 0 },
  ),
  eventLog,
);
state = result.state;
eq(
  result.decision.events.map((item) => item.kind),
  [
    "interruption.confirmed",
    "generation.cancel_requested",
    "turn.canceled",
  ],
  "confirmed interruption and generation advance commit atomically",
);
eq(
  result.decision.effects.map((item) => item.kind),
  ["speaker.flush", "generation.abort"],
  "confirmed interruption flushes before aborting provider work",
);
eq(state.generation.currentId, 1, "cancellation reserves next generation first");
eq(state.generation.lastCanceledId, 0, "canceled generation is retained");
eq(state.turn.phase, "canceled", "interrupted response turn is terminal");
eq(
  state.providerRequests["model-request-1"].status,
  "canceled",
  "generation cancellation terminalizes live provider requests",
);
eq(
  state.providerRequests["tts-request-1"].status,
  "canceled",
  "generation cancellation terminalizes live TTS requests",
);
state = mustCommit(
  state,
  command(
    "playback.stopped",
    {
      utteranceId: "utterance-1",
      generationId: 0,
      deviceEpoch: 1,
      highestContiguousSample: 400,
      ackSequence: 2,
      chunkSequence: 0,
      contentHash: "c".repeat(64),
      confidence: "unknown",
      reason: "confirmed_interruption",
    },
    { actor: "speaker" },
  ),
  eventLog,
).state;
eq(
  state.heardByUtterance["utterance-1"].confidence,
  "device_ack",
  "unknown final position cannot erase the last confirmed progress confidence",
);
result = mustCommit(
  state,
  command(
    "playback.reconcile",
    {
      utteranceId: "utterance-1",
      generationId: 0,
      highestContiguousSample: 400,
      confirmedThroughSample: 400,
      heardTextEnd: 0,
      unheardRef: "unheard-ref-1",
      confidence: "device_ack",
      reason: "confirmed_interruption",
    },
    { actor: "session" },
  ),
  eventLog,
);
state = result.state;
eq(
  result.decision.events.map((item) => item.kind),
  ["conversation.assistant_unheard_recorded"],
  "history repair commits no text beyond a fully heard alignment segment",
);
eq(
  state.assistantHistory["utterance-1"].status,
  "unheard",
  "projection records interrupted generated text as unheard",
);

const stale = decideSessionCommand(
  state,
  command(
    "generation.canceled",
    { generationId: 0, reason: "provider_ack" },
    { observedGenerationId: 0 },
  ),
);
ok(!stale.accepted, "stale observed generation is rejected at ingress");
eq(stale.reason, "stale_generation", "stale rejection is typed");
eq(stale.events.length, 0, "stale command appends no event");

const replayed = replaySessionEvents(SESSION_ID, eventLog);
eq(replayed, state, "full event replay is deterministic");

function throws(fn, pattern, message) {
  try {
    fn();
    ok(false, message);
  } catch (error) {
    ok(pattern.test(String(error && error.message)), message);
  }
}

const badOffset = { ...eventLog[eventLog.length - 1], sessionOffset: state.lastOffset + 2 };
throws(
  () => projectSessionEvent(state, badOffset),
  /offset is not contiguous/,
  "projector rejects an event-log gap",
);

report("v3-projector");
