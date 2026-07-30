const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  DEFAULT_VOICE_FEATURE_FLAGS,
  normalizeVoiceFeatureFlags,
} = loadTs("src/shared/voice-orchestration.ts");

const keys = Object.keys(DEFAULT_VOICE_FEATURE_FLAGS);
eq(keys.length, 17, "all seventeen rollout gates are represented");
ok(
  keys.every((key) => DEFAULT_VOICE_FEATURE_FLAGS[key] === false),
  "every rollout gate defaults off",
);

const partial = normalizeVoiceFeatureFlags({
  streamingStt: true,
  cloudTts: true,
});
ok(partial.streamingStt && partial.cloudTts, "valid booleans are preserved");
ok(!partial.eventOrchestration, "missing flags remain off");

const hostile = normalizeVoiceFeatureFlags({
  streamingStt: "yes",
  cloudStt: 1,
  naturalBargeIn: null,
  extra: true,
});
ok(
  keys.every((key) => hostile[key] === false),
  "invalid values cannot opt an installation into a rollout",
);
eq(
  normalizeVoiceFeatureFlags(null),
  DEFAULT_VOICE_FEATURE_FLAGS,
  "null settings normalize safely",
);

report("voice-orchestration");
