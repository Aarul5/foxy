const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  DEFAULT_VOICE_FEATURE_FLAGS,
  normalizeVoiceFeatureFlags,
} = loadTs("src/shared/voice-orchestration.ts");

const keys = Object.keys(DEFAULT_VOICE_FEATURE_FLAGS);
eq(keys.length, 17, "all seventeen rollout gates are represented");
ok(
  [
    "v3ContinuousMedia",
    "v3SemanticTurn",
    "v3ProviderEffects",
    "eventOrchestration",
    "audioWorkletCapture",
    "neuralVad",
    "streamingStt",
    "naturalBargeIn",
  ].every((key) => DEFAULT_VOICE_FEATURE_FLAGS[key] === true),
  "the local V3 interaction path defaults on",
);
ok(
  [
    "cloudStt",
    "cloudTts",
    "structuredTools",
    "v3ReadActions",
    "v3WriteActions",
  ].every((key) => DEFAULT_VOICE_FEATURE_FLAGS[key] === false),
  "cloud data flow and autonomous actions remain default-off",
);

const partial = normalizeVoiceFeatureFlags({
  streamingStt: true,
  cloudTts: true,
});
ok(partial.streamingStt && partial.cloudTts, "valid booleans are preserved");
ok(partial.eventOrchestration, "missing flags inherit the safe V3 defaults");

const hostile = normalizeVoiceFeatureFlags({
  streamingStt: "yes",
  cloudStt: 1,
  naturalBargeIn: null,
  extra: true,
});
ok(
  keys.every(
    (key) => hostile[key] === DEFAULT_VOICE_FEATURE_FLAGS[key],
  ),
  "invalid values cannot override the declared defaults",
);
eq(
  normalizeVoiceFeatureFlags(null),
  DEFAULT_VOICE_FEATURE_FLAGS,
  "null settings normalize safely",
);

report("voice-orchestration");
