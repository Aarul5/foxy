const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  OverlapClassifier,
  OVERLAP_CLASSIFIER_VERSION,
} = loadTs("src/main/agent/voice/turn/overlap-classifier.ts");
const {
  decideResponseTiming,
} = loadTs("src/main/agent/voice/response-timing-policy.ts");
const {
  FinalPlaybackAckBarrier,
  FINAL_PLAYBACK_ACK_TIMEOUT_MS,
} = loadTs("src/main/agent/session-v3/interruption-recovery.ts");
const {
  initialSessionProjection,
} = loadTs("src/main/agent/session-v3/state.ts");
const {
  decideSessionCommand,
} = loadTs("src/main/agent/session-v3/decider.ts");
const {
  materializeSessionEvent,
} = loadTs("src/main/agent/session-v3/events.ts");
const {
  projectSessionEvent,
} = loadTs("src/main/agent/session-v3/projector.ts");

const classifier = new OverlapClassifier();
const base = {
  candidateId: "candidate-overlap",
  transcript: "yeah",
  transcriptStable: true,
  speechDurationMs: 420,
  continuationObserved: false,
  nonLexical: false,
  echoRisk: "low",
  renderCorrelation: 0.1,
  clippingRate: 0,
  backchannelAcousticConfidence: 0.9,
  prosodyContinuationConfidence: 0.1,
  directedSpeechConfidence: 0.4,
  language: "en",
};

let decision = classifier.classify(base);
eq(decision.classification, "backchannel", "short lexical acknowledgement needs acoustic agreement");
eq(decision.evidenceVersion, OVERLAP_CLASSIFIER_VERSION, "classification is policy-versioned");

decision = classifier.classify({
  ...base,
  transcript: "mm-hm",
  nonLexical: true,
  backchannelAcousticConfidence: 0.82,
});
eq(decision.classification, "backchannel", "short non-lexical hum retains assistant floor");

decision = classifier.classify({
  ...base,
  backchannelAcousticConfidence: 0.2,
});
eq(decision.classification, "uncertain", "a word list alone cannot classify a backchannel");

decision = classifier.classify({
  ...base,
  transcript: "yeah but only show the TypeScript files",
  speechDurationMs: 1_200,
  continuationObserved: true,
  prosodyContinuationConfidence: 0.94,
  directedSpeechConfidence: 0.9,
});
eq(decision.classification, "interruption", "continued correction takes the floor");
eq(decision.mode, "correction", "continued correction retains typed interruption mode");

decision = classifier.classify({
  ...base,
  transcript: "stop",
  speechDurationMs: 310,
  directedSpeechConfidence: 0.8,
  backchannelAcousticConfidence: 0,
});
eq(decision.classification, "interruption", "high-confidence stop skips the long semantic window");
eq(decision.mode, "stop", "deterministic stop has emergency mode");

decision = classifier.classify({
  ...base,
  transcript: "stop",
  echoRisk: "high",
  renderCorrelation: 0.93,
  directedSpeechConfidence: 0.99,
});
eq(decision.classification, "noise", "echo gating precedes command-looking transcript");

let state = {
  ...initialSessionProjection("session-overlap"),
  lifecycle: "open",
  privacyMode: "engaged",
  capture: "live",
  floor: "shared",
  speechCandidate: {
    candidateId: "candidate-overlap",
    deviceEpoch: 1,
    sourceSample: 0,
    overlap: true,
  },
  generation: {
    currentId: 3,
    status: "active",
    activeTurnId: "turn-assistant",
    lastCanceledId: null,
  },
  playback: {
    status: "playing",
    utteranceId: "utterance-1",
    generationId: 3,
    deviceEpoch: 1,
    startedAtSample: 0,
    highestAcknowledgedSample: 640,
    highestDeviceAcknowledgedSample: 480,
    lastAckSequence: 2,
    confidence: "device_ack",
    chunkSequence: 0,
    contentHash: "a".repeat(64),
  },
};
const command = {
  schemaVersion: 3,
  commandId: "command-uncertain",
  sessionId: "session-overlap",
  traceId: "trace-overlap",
  policyVersion: "policy-v1",
  actor: "turn_detector",
  kind: "overlap.classify",
  monotonicMs: 10,
  occurredAt: 10,
  payload: {
    candidateId: "candidate-overlap",
    classification: "uncertain",
    confidence: 0.55,
    reason: "bounded_observation_required",
    evidenceVersion: OVERLAP_CLASSIFIER_VERSION,
  },
};
const actorDecision = decideSessionCommand(state, command);
ok(actorDecision.accepted, "actor accepts bounded uncertain overlap");
eq(actorDecision.effects, [], "uncertain overlap does not cancel or resume a generation");
const event = materializeSessionEvent({
  eventId: "event-uncertain",
  sessionId: "session-overlap",
  sessionOffset: 1,
  idempotencyKey: "uncertain-1",
  traceId: "trace-overlap",
  policyVersion: "policy-v1",
  monotonicMs: 10,
  occurredAt: 10,
  proposal: actorDecision.events[0],
});
state = projectSessionEvent(state, event);
eq(state.generation.currentId, 3, "uncertain overlap retains the generation");
eq(state.floor, "shared", "uncertain overlap keeps a shared observation floor");
eq(state.speechCandidate.candidateId, "candidate-overlap", "uncertain overlap retains candidate evidence");

const barrier = new FinalPlaybackAckBarrier();
ok(barrier.arm(state, 1_000, "confirmed_interruption"), "final acknowledgement barrier arms from playing identity");
eq(barrier.expire(1_000 + FINAL_PLAYBACK_ACK_TIMEOUT_MS - 1), undefined, "barrier waits for bounded device acknowledgement");
const fallback = barrier.expire(1_000 + FINAL_PLAYBACK_ACK_TIMEOUT_MS);
eq(fallback.highestContiguousSample, 480, "timeout never promotes scheduler-estimated audio to heard");
eq(fallback.confidence, "unknown", "timeout repair is explicitly conservative");
eq(fallback.ackSequence, 3, "timeout acknowledgement remains monotonic");

const acknowledged = new FinalPlaybackAckBarrier();
acknowledged.arm(state, 2_000, "confirmed_interruption");
ok(acknowledged.acknowledge({ utteranceId: "utterance-1", generationId: 3 }), "real final acknowledgement resolves the barrier");
eq(acknowledged.expire(9_000), undefined, "resolved barrier cannot emit a duplicate stop");

const clips = [
  {
    clipId: "checking",
    kind: "started_read",
    durationMs: 500,
    text: "Let me check.",
  },
  {
    clipId: "done",
    kind: "started_work",
    durationMs: 400,
    text: "Done.",
  },
  {
    clipId: "working",
    kind: "started_work",
    durationMs: 650,
    text: "I’m working on that.",
  },
];
let timing = decideResponseTiming({
  effectCommitted: true,
  predictedMeaningfulAudioMs: 1_200,
  realClauseQueued: false,
  recentClipIds: [],
  candidates: clips,
});
eq(timing.acknowledgement.clipId, "checking", "short truthful local acknowledgement may bridge real latency");
ok(timing.firstMeaningfulAudioMetric, "filler never replaces first meaningful audio measurement");

timing = decideResponseTiming({
  effectCommitted: true,
  predictedMeaningfulAudioMs: 1_200,
  realClauseQueued: false,
  recentClipIds: ["checking"],
  candidates: clips,
});
eq(timing.acknowledgement.clipId, "working", "recent acknowledgement is not repeated");

timing = decideResponseTiming({
  effectCommitted: false,
  predictedMeaningfulAudioMs: 2_000,
  realClauseQueued: false,
  recentClipIds: [],
  candidates: clips,
});
eq(timing.acknowledgement, undefined, "uncommitted work cannot produce a spoken status");

timing = decideResponseTiming({
  effectCommitted: true,
  predictedMeaningfulAudioMs: 500,
  realClauseQueued: true,
  recentClipIds: [],
  candidates: clips,
});
eq(timing.acknowledgement, undefined, "ready meaningful speech is never delayed by filler");

report("v3-interruption-policy");
