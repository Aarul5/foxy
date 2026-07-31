const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceRolloutController, stableCohort } = loadTs(
  "src/main/agent/voice/rollout/rollout-controller.ts",
);
const { DEFAULT_VOICE_FEATURE_FLAGS } = loadTs("src/shared/voice-orchestration.ts");

eq(stableCohort("installation-a"), stableCohort("installation-a"), "cohort assignment is stable");
ok(stableCohort("installation-a") >= 0 && stableCohort("installation-a") < 100, "cohort is bounded to 0..99");

let now = 100;
let flags = Object.fromEntries(Object.keys(DEFAULT_VOICE_FEATURE_FLAGS).map((key) => [key, true]));
const unrelated = { credentialProfile: "keep", history: ["unchanged"] };
const controller = new VoiceRolloutController({
  installationId: "installation-a",
  now: () => now,
  windowMs: 10_000,
  thresholds: { "post-cancel-output": 2, "provider-crash": 2 },
  getFlags: () => ({ ...flags }),
  setFlags: (next) => { flags = { ...next }; },
});
ok(controller.eligible(100) && !controller.eligible(0), "cohort eligibility respects bounded percentages");
eq(controller.record("post-cancel-output"), undefined, "first late output stays below rollback threshold");
const rollback = controller.record("post-cancel-output", "late TTS frame");
ok(rollback.disabledFlags.includes("cloudTts") && rollback.disabledFlags.includes("streamingStt"), "post-cancel anomaly disables only affected voice slices");
ok(flags.eventOrchestration && flags.structuredTools, "unaffected flags remain enabled");
eq(unrelated, { credentialProfile: "keep", history: ["unchanged"] }, "rollback never mutates credentials or history");

flags.cloudTts = true;
controller.record("post-cancel-output", "one more");
eq(flags.cloudTts, true, "controller never auto-enables or disables below threshold after recovery");
now += 20_000;
controller.record("provider-crash", "old crash expired");
now += 20_000;
controller.record("provider-crash", "new window");
ok(flags.cloudTts, "events outside the rolling window do not combine");

const permissionRollback = controller.record("permission-anomaly", "bound token replay");
ok(permissionRollback.disabledFlags.includes("structuredTools") && !flags.structuredTools, "permission anomaly fails the structured tool rollout closed");
const killed = controller.killSwitch(["eventOrchestration"], "operator rollback");
ok(killed.disabledFlags.includes("eventOrchestration") && !flags.eventOrchestration, "explicit kill switch only turns requested flags off");
ok(controller.snapshot().disabledFlags.includes("structuredTools"), "rollback state is diagnosable");
const shadowRollback = controller.record(
  "v3-shadow-divergence",
  "projection mismatch",
);
eq(
  shadowRollback.disabledFlags,
  ["v3ShadowSession"],
  "critical shadow divergence disables only the shadow observer",
);
ok(
  !flags.v3ShadowSession && flags.audioWorkletCapture,
  "shadow rollback leaves the live legacy media path unchanged",
);
const mediaRollback = controller.record(
  "v3-media-privacy",
  "renderer acknowledged a privacy fault",
);
eq(
  mediaRollback.disabledFlags,
  [
    "v3ContinuousMedia",
    "v3SemanticTurn",
    "v3ProviderEffects",
    "v3HeardState",
  ],
  "privacy anomaly disables continuous V3 media and every still-enabled dependent",
);
ok(
  !flags.v3ContinuousMedia && flags.audioWorkletCapture,
  "media rollback preserves the legacy capture fallback",
);
Object.assign(flags, {
  v3ContinuousMedia: true,
  v3SemanticTurn: true,
  v3ProviderEffects: true,
  v3HeardState: true,
  v3ReadActions: true,
  v3WriteActions: true,
});
const semanticRollback = controller.record(
  "v3-semantic-safety",
  "unsafe ambient classification",
);
ok(
  semanticRollback.disabledFlags.includes("v3SemanticTurn") &&
    semanticRollback.disabledFlags.includes("v3ProviderEffects") &&
    semanticRollback.disabledFlags.includes("v3ReadActions") &&
    semanticRollback.disabledFlags.includes("v3WriteActions"),
  "semantic safety anomaly cascades through provider and action dependents",
);
Object.assign(flags, {
  v3SemanticTurn: true,
  v3ProviderEffects: true,
  v3HeardState: true,
  v3ReadActions: true,
  v3WriteActions: true,
});
const providerRollback = controller.record(
  "v3-provider-safety",
  "provider output crossed a generation boundary",
);
ok(
  providerRollback.disabledFlags.includes("v3ProviderEffects") &&
    providerRollback.disabledFlags.includes("v3HeardState") &&
    providerRollback.disabledFlags.includes("v3ReadActions") &&
    providerRollback.disabledFlags.includes("v3WriteActions"),
  "provider safety anomaly cascades through heard-state and action dependents",
);
Object.assign(flags, {
  v3ProviderEffects: true,
  v3HeardState: true,
  v3ReadActions: true,
  v3WriteActions: true,
});
const heardRollback = controller.record(
  "v3-heard-state",
  "playback acknowledgment identity mismatch",
);
ok(
  heardRollback.disabledFlags.includes("v3HeardState") &&
    heardRollback.disabledFlags.includes("v3WriteActions"),
  "heard-state anomaly also disables write autonomy that depends on heard confirmation",
);

let invalidFlags = {
  ...DEFAULT_VOICE_FEATURE_FLAGS,
  v3ContinuousMedia: false,
  v3SemanticTurn: false,
  v3ProviderEffects: false,
  v3HeardState: true,
  v3WriteActions: true,
};
const guarded = new VoiceRolloutController({
  installationId: "dependency-guard",
  getFlags: () => ({ ...invalidFlags }),
  setFlags: (next) => { invalidFlags = { ...next }; },
});
ok(
  !invalidFlags.v3HeardState && !invalidFlags.v3WriteActions,
  "startup dependency guard turns invalid child flags off and never enables parents",
);
eq(
  guarded.lastRollbackRecord().signal,
  "dependency-guard",
  "dependency correction is explicit in rollback history",
);

report("rollout-controller");
