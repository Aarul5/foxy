const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { sanitizeVoiceBehaviorEvent } = loadTs(
  "src/main/agent/voice/observability/voice-behavior-audit.ts",
);

const valid = sanitizeVoiceBehaviorEvent({
  name: "endpoint.decided",
  occurredAtMs: 1234.6,
  traceId: "trace-123",
  state: "recording",
  attributes: {
    reason: "automatic",
    elapsedMs: 6400,
    incomplete: true,
    transcript: "must not persist",
    audioBytes: 9999,
    bad_key: "ignored",
  },
});
eq(
  valid,
  {
    name: "endpoint.decided",
    occurredAtMs: 1235,
    traceId: "trace-123",
    state: "recording",
    attributes: {
      reason: "automatic",
      elapsedMs: 6400,
      incomplete: true,
    },
  },
  "valid content-free behavior metadata is normalized",
);
eq(sanitizeVoiceBehaviorEvent(null), null, "null payload is rejected");
eq(
  sanitizeVoiceBehaviorEvent({ name: "../../escape", occurredAtMs: 1 }),
  null,
  "unsafe event name is rejected",
);
eq(
  sanitizeVoiceBehaviorEvent({ name: "state.changed", occurredAtMs: NaN }),
  null,
  "non-finite time is rejected",
);
ok(
  !JSON.stringify(valid).includes("must not persist"),
  "transcript content cannot enter the durable behavior audit",
);

report("voice-behavior-audit");
