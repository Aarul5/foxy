const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  SESSION_EVENT_SCHEMA_VERSION,
  canonicalSessionJson,
  hashSessionEventPayload,
  materializeSessionEvent,
  validateStoredSessionEvent,
} = loadTs("src/main/agent/session-v3/events.ts");
const {
  SESSION_COMMAND_SCHEMA_VERSION,
  validateSessionCommand,
} = loadTs("src/main/agent/session-v3/commands.ts");

function throws(fn, pattern, message) {
  try {
    fn();
    ok(false, message);
  } catch (error) {
    ok(pattern.test(String(error && error.message)), message);
  }
}

eq(SESSION_EVENT_SCHEMA_VERSION, 3, "event schema is explicitly V3");
eq(SESSION_COMMAND_SCHEMA_VERSION, 3, "command schema is explicitly V3");
eq(
  canonicalSessionJson({ z: 1, nested: { y: true, a: "x" }, a: 2 }),
  '{"a":2,"nested":{"a":"x","y":true},"z":1}',
  "canonical JSON sorts every object level",
);
eq(
  hashSessionEventPayload({ b: 2, a: 1 }),
  hashSessionEventPayload({ a: 1, b: 2 }),
  "payload hash is independent of property insertion order",
);

const valid = materializeSessionEvent({
  eventId: "event-1",
  sessionId: "session-1",
  sessionOffset: 1,
  idempotencyKey: "command-1:0",
  traceId: "trace-1",
  policyVersion: "policy-v1",
  monotonicMs: 10,
  occurredAt: 1_700_000_000_000,
  proposal: {
    kind: "session.opened",
    actor: "session",
    privacyClass: "metadata",
    payload: { listeningMode: "continuous", privacyMode: "engaged" },
  },
});
validateStoredSessionEvent(valid);
eq(valid.sessionOffset, 1, "materialized event has canonical offset");
ok(/^[a-f0-9]{64}$/.test(valid.payloadHash), "materialized event has SHA-256 payload hash");

throws(
  () =>
    materializeSessionEvent({
      eventId: "event-raw",
      sessionId: "session-1",
      sessionOffset: 2,
      idempotencyKey: "command-raw:0",
      traceId: "trace-1",
      policyVersion: "policy-v1",
      monotonicMs: 11,
      occurredAt: 1_700_000_000_001,
      proposal: {
        kind: "speech.candidate_started",
        actor: "renderer",
        privacyClass: "metadata",
        payload: { pcm: Buffer.from([1, 2, 3]) },
      },
    }),
  /Raw audio|binary/,
  "raw audio bytes cannot enter the canonical log",
);

throws(
  () => canonicalSessionJson({ confidence: Number.NaN }),
  /non-finite/,
  "non-finite values are rejected",
);
throws(
  () => canonicalSessionJson({ value: undefined }),
  /non-JSON/,
  "undefined values are rejected instead of silently disappearing",
);
const cyclic = {};
cyclic.self = cyclic;
throws(
  () => canonicalSessionJson(cyclic),
  /cycles/,
  "cyclic payloads are rejected",
);
throws(
  () => validateStoredSessionEvent({ ...valid, sessionOffset: 0 }),
  /sessionOffset/,
  "stored offsets begin at one",
);
throws(
  () =>
    validateStoredSessionEvent({
      ...valid,
      payload: { listeningMode: "continuous", privacyMode: "muted" },
    }),
  /hash mismatch/,
  "payload tampering is detected",
);

const openCommand = {
  schemaVersion: 3,
  commandId: "command-open",
  sessionId: "session-1",
  traceId: "trace-1",
  policyVersion: "policy-v1",
  actor: "renderer",
  kind: "session.open",
  expectedOffset: 0,
  monotonicMs: 1,
  occurredAt: 1_700_000_000_000,
  payload: {
    privacyMode: "engaged",
    listeningMode: "continuous",
  },
};
validateSessionCommand(openCommand);
throws(
  () => validateSessionCommand({ ...openCommand, actor: "untrusted-adapter" }),
  /actor/,
  "command actor is runtime validated",
);
throws(
  () => validateSessionCommand({ ...openCommand, expectedOffset: -1 }),
  /expectedOffset/,
  "negative optimistic offsets are rejected",
);
throws(
  () =>
    validateSessionCommand({
      ...openCommand,
      payload: { privacyMode: "engaged", listeningMode: "wake_window" },
    }),
  /continuous listening/,
  "V3 engaged command contract has no mandatory wake-window mode",
);
throws(
  () =>
    validateSessionCommand({
      ...openCommand,
      kind: "capture.started",
      payload: { deviceEpoch: 1, sourceSample: -1 },
    }),
  /sourceSample/,
  "negative media positions are rejected",
);
const intentCommand = {
  ...openCommand,
  commandId: "command-intent",
  actor: "turn_detector",
  kind: "intent.adjudicate",
  payload: {
    turnId: "turn-1",
    decisionId: "decision-1",
    classification: "conversation",
    confidence: 0.92,
    reason: "engaged_explicit_command",
    explicitCommand: true,
    actionPermission: "candidate_only",
  },
};
validateSessionCommand(intentCommand);
throws(
  () =>
    validateSessionCommand({
      ...intentCommand,
      payload: {
        ...intentCommand.payload,
        classification: "control",
      },
    }),
  /requires exactly one control/,
  "control intent cannot omit its bounded control operation",
);
throws(
  () =>
    validateSessionCommand({
      ...intentCommand,
      payload: {
        ...intentCommand.payload,
        actionPermission: "execute",
      },
    }),
  /action permission/,
  "intent adjudication cannot directly authorize execution",
);

report("v3-event-contracts");
