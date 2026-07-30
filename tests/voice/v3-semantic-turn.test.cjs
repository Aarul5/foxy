const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  BaselineSemanticTurnDetector,
} = loadTs(
  "src/main/agent/voice/turn/baseline-semantic-turn-detector.ts",
);
const { IntentAdjudicator } = loadTs(
  "src/main/agent/voice/turn/intent-adjudicator.ts",
);

function makeDetector() {
  let candidate = 0;
  return new BaselineSemanticTurnDetector(
    () => `candidate-${++candidate}`,
  );
}

let sourceSample = 0;
function acoustic(overrides = {}) {
  const durationMs = overrides.durationMs ?? 20;
  const samples = Math.round(16_000 * (durationMs / 1_000));
  const value = {
    sessionId: "session-semantic",
    mediaEpoch: 1,
    deviceEpoch: 0,
    sourceSampleStart: sourceSample,
    sourceSampleEnd: sourceSample + samples,
    durationMs,
    rms: 0.04,
    speechProbability: 0.9,
    echoRisk: "low",
    assistantSpeaking: false,
    occurredAtMs: 1_700_000_000_000 + sourceSample,
    ...overrides,
  };
  sourceSample += samples;
  return value;
}

function feed(detector, count, overrides) {
  const signals = [];
  for (let index = 0; index < count; index++) {
    signals.push(...detector.observeFrame(acoustic(overrides)));
  }
  return signals;
}

function revision(candidateId, overrides = {}) {
  return {
    candidateId,
    revisionId: `${candidateId}-revision-1`,
    contentRef: `${candidateId}:content`,
    stability: 0.95,
    incompletePhrase: false,
    final: false,
    directedSpeechConfidence: 0.9,
    explicitCommandConfidence: 0.9,
    language: "en",
    ...overrides,
  };
}

sourceSample = 0;
{
  const detector = makeDetector();
  eq(feed(detector, 3).length, 0, "brief attack does not create a speech candidate");
  const started = feed(detector, 1);
  eq(started[0].kind, "speech_candidate_started", "sustained speech starts a candidate");
  eq(started[0].sourceSample, 0, "candidate preserves the first speech sample");
  const candidateId = started[0].candidateId;
  detector.observeTranscript(revision(candidateId));
  feed(detector, 8);
  const earlySilence = feed(detector, 20, {
    rms: 0.001,
    speechProbability: 0.05,
  });
  ok(
    earlySilence.some((signal) => signal.kind === "endpoint_candidate"),
    "acoustic pause produces a reversible endpoint candidate",
  );
  ok(
    !earlySilence.some((signal) => signal.kind === "endpoint_committed"),
    "candidate pause does not immediately commit the turn",
  );
  const committed = feed(detector, 13, {
    rms: 0.001,
    speechProbability: 0.05,
  });
  const commit = committed.find((signal) => signal.kind === "endpoint_committed");
  ok(commit, "stable complete transcript commits after the bounded natural pause");
  eq(commit.transcriptRevisionId, `${candidateId}-revision-1`, "commit pins revision");
  eq(commit.contentRef, `${candidateId}:content`, "commit persists only content reference");
}

sourceSample = 0;
{
  const detector = makeDetector();
  const candidateId = feed(detector, 4)[0].candidateId;
  detector.observeTranscript(
    revision(candidateId, {
      stability: 0.7,
      incompletePhrase: true,
      explicitCommandConfidence: 0.2,
    }),
  );
  feed(detector, 12);
  const endpoint = feed(detector, 20, {
    rms: 0.001,
    speechProbability: 0.05,
  });
  ok(
    endpoint.some((signal) => signal.kind === "endpoint_candidate"),
    "thinking pause becomes provisional",
  );
  const resumed = feed(detector, 1);
  eq(resumed[0].kind, "endpoint_revoked", "speech resumption revokes provisional endpoint");
  eq(
    detector.snapshot().candidateId,
    candidateId,
    "revocation keeps the same user-floor candidate",
  );
  feed(detector, 4);
  const shortPause = feed(detector, 50, {
    rms: 0.001,
    speechProbability: 0.05,
  });
  ok(
    !shortPause.some((signal) => signal.kind === "endpoint_committed"),
    "incomplete phrase gets a longer pause budget",
  );
  const longPause = feed(detector, 61, {
    rms: 0.001,
    speechProbability: 0.05,
  });
  ok(
    longPause.some((signal) => signal.kind === "endpoint_committed"),
    "incomplete phrase eventually commits without a wake-word turn window",
  );
}

sourceSample = 0;
{
  const detector = makeDetector();
  feed(detector, 16);
  const signals = feed(detector, 130, {
    rms: 0.001,
    speechProbability: 0.05,
  });
  ok(
    signals.some(
      (signal) =>
        signal.kind === "candidate_discarded" &&
        signal.reason === "no_transcript",
    ),
    "speech with no transcript is discarded instead of creating an accidental turn",
  );
}

sourceSample = 0;
{
  const detector = makeDetector();
  const signals = feed(detector, 20, {
    echoRisk: "high",
    assistantSpeaking: true,
  });
  eq(signals.length, 0, "high echo-risk playback never opens a speech candidate");
}

const adjudicator = new IntentAdjudicator();
const baseIntent = {
  decisionId: "decision-1",
  committed: true,
  transcript: "what changed in this project",
  transcriptStable: true,
  overlap: false,
  speechDurationMs: 1_400,
  continuationObserved: false,
  nonLexical: false,
  backchannelAcousticConfidence: 0,
  echoRisk: "low",
  engagedSession: true,
  foregroundInteraction: true,
  directedSpeechConfidence: 0.9,
  explicitCommandConfidence: 0.95,
  language: "en",
};
let decision = adjudicator.adjudicate(baseIntent);
eq(decision.classification, "conversation", "engaged speech needs no wake phrase");
eq(decision.actionPermission, "candidate_only", "explicit command permits proposal only");
ok(decision.explicitCommand, "explicit command evidence remains machine-readable");

decision = adjudicator.adjudicate({
  ...baseIntent,
  committed: false,
});
eq(decision.classification, "ignore", "uncommitted partial cannot create intent");
eq(decision.actionPermission, "forbidden", "uncommitted partial cannot authorize action");

decision = adjudicator.adjudicate({
  ...baseIntent,
  foregroundInteraction: false,
  directedSpeechConfidence: 0.1,
  explicitCommandConfidence: 0.95,
});
eq(decision.classification, "ignore", "low-attention ambient speech is ignored");
eq(decision.reason, "ambient_attention", "ambient rejection is observable");

decision = adjudicator.adjudicate({
  ...baseIntent,
  transcript: "I was thinking about the architecture",
  explicitCommandConfidence: 0.2,
});
eq(decision.classification, "conversation", "natural engaged conversation remains responsive");
eq(decision.actionPermission, "forbidden", "non-command conversation cannot propose actions");

decision = adjudicator.adjudicate({
  ...baseIntent,
  transcript: "mm-hm",
  overlap: true,
  speechDurationMs: 420,
  backchannelAcousticConfidence: 0.9,
  explicitCommandConfidence: 0.05,
});
eq(decision.classification, "backchannel", "short overlap acknowledgement is a backchannel");
eq(decision.actionPermission, "forbidden", "backchannel can never authorize action");

decision = adjudicator.adjudicate({
  ...baseIntent,
  transcript: "",
  overlap: true,
  speechDurationMs: 260,
  continuationObserved: false,
  nonLexical: true,
  backchannelAcousticConfidence: 0.9,
  explicitCommandConfidence: 0,
});
eq(decision.classification, "backchannel", "short non-lexical hum is a backchannel");
eq(decision.actionPermission, "forbidden", "non-lexical hum cannot authorize action");

decision = adjudicator.adjudicate({
  ...baseIntent,
  transcript: "yeah but show only the filenames",
  overlap: true,
  speechDurationMs: 1_200,
  continuationObserved: true,
});
eq(decision.classification, "conversation", "continued correction is not a backchannel");

decision = adjudicator.adjudicate({
  ...baseIntent,
  transcript: "mute the microphone",
  foregroundInteraction: false,
  directedSpeechConfidence: 0.5,
});
eq(decision.classification, "control", "bounded exact mute is deterministic");
eq(decision.control, "mute", "mute remains a typed control");
eq(decision.actionPermission, "forbidden", "privacy control bypasses action authority");

decision = adjudicator.adjudicate({
  ...baseIntent,
  echoRisk: "high",
});
eq(decision.classification, "ignore", "echo evidence overrides command-looking transcript");
eq(decision.actionPermission, "forbidden", "echo cannot authorize action");

report("v3-semantic-turn");
