const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  VoiceV3MediaPolicy,
  parseVoiceV3PrivacyMode,
  sanitizeVoiceV3DeviceAck,
} = loadTs("src/main/agent/session-v3/media-policy.ts");

let id = 0;
let now = 1_000;
const policy = new VoiceV3MediaPolicy({
  now: () => now++,
  createId: () => `id-${++id}`,
});

eq(policy.current().desired, "closed", "continuous media starts fail-closed");
const opened = policy.sync(true, "enabled");
eq(opened.desired, "closed", "rollout eligibility alone stays fail-closed");
eq(opened.privacyMode, "muted", "startup restore cannot imply microphone consent");
eq(opened.sessionId, null, "eligibility creates no session before a fresh gesture");
eq(
  policy.sync(true).commandId,
  opened.commandId,
  "idempotent settings sync does not churn device commands",
);

const explicitlyEngaged = policy.setPrivacy("engaged");
eq(explicitlyEngaged.desired, "open", "fresh user gesture opens an engaged session");
eq(explicitlyEngaged.privacyMode, "engaged", "engaged session listens continuously");
ok(explicitlyEngaged.sessionId, "engaged media command has an authoritative session id");
const local = policy.setPrivacy("local_monitor");
eq(local.desired, "open", "local monitor retains device ownership");
eq(local.privacyMode, "local_monitor", "local monitor is explicit");
const muted = policy.setPrivacy("muted");
eq(muted.desired, "open", "privacy mute keeps the session but stops capture");
eq(muted.privacyMode, "muted", "privacy mute is authoritative");

const killed = policy.kill("panic button");
eq(killed.desired, "closed", "kill switch closes the renderer edge");
eq(killed.privacyMode, "muted", "kill switch always commands mute");
eq(
  policy.sync(true).commandId,
  killed.commandId,
  "settings refresh cannot silently clear a kill latch",
);
const restarted = policy.setPrivacy("engaged");
eq(restarted.desired, "open", "explicit engage clears the kill latch");
ok(
  restarted.sessionId !== explicitlyEngaged.sessionId,
  "restart after kill creates a new session identity",
);

const disabled = policy.sync(false, "flag-disabled");
eq(disabled.desired, "closed", "rollout disable closes continuous media");
eq(disabled.sessionId, restarted.sessionId, "close command identifies the stopped session");
const reeligible = policy.sync(true);
eq(reeligible.sessionId, null, "re-enable still awaits a fresh gesture");
eq(reeligible.desired, "closed", "persisted eligibility cannot auto-resume capture");
eq(
  policy.setPrivacy("engaged").sessionId !== restarted.sessionId,
  true,
  "explicit engage after re-enable starts a fresh session",
);

eq(parseVoiceV3PrivacyMode("engaged"), "engaged", "known privacy mode parses");
eq(parseVoiceV3PrivacyMode("always-on"), undefined, "unknown privacy mode is rejected");

const validAck = {
  schemaVersion: 3,
  commandId: "media-1",
  sessionId: "session-a",
  lifecycle: "open",
  transport: "live",
  privacyMode: "engaged",
  mediaEpoch: 1,
  deviceEpoch: 0,
  highestSourceSample: 320,
  occurredAtMs: 1_000,
};
eq(sanitizeVoiceV3DeviceAck(validAck), validAck, "bounded device acknowledgement is accepted");
eq(
  sanitizeVoiceV3DeviceAck({ ...validAck, pcm: new Float32Array(320) }),
  validAck,
  "sanitizer returns a content-free acknowledgement projection",
);
eq(
  sanitizeVoiceV3DeviceAck({ ...validAck, privacyMode: "ambient-upload" }),
  undefined,
  "unknown privacy state fails closed",
);
eq(
  sanitizeVoiceV3DeviceAck({ ...validAck, highestSourceSample: -1 }),
  undefined,
  "negative media positions are rejected",
);

report("v3-media-policy");
