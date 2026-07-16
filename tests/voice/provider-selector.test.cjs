const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceProviderSelector, VoiceProviderSelectionError } = loadTs(
  "src/main/agent/voice/providers/provider-selector.ts",
);

function candidate(providerId, locality, overrides = {}) {
  return {
    providerId,
    profileId: locality === "cloud" ? `${providerId}-profile@1` : "local",
    capabilities: {
      id: providerId,
      kind: "stt",
      locality,
      streaming: true,
      cancellable: true,
      languages: ["multilingual"],
      sampleRates: [16000],
      encodings: ["pcm_f32le"],
      supportsResume: false,
      ...(overrides.capabilities || {}),
    },
    runtimeState: "warm",
    circuitState: "closed",
    healthState: "healthy",
    credentialValid: true,
    policyAllowed: true,
    dataClassConsented: true,
    offlineAvailable: locality === "local",
    recentLatencyMs: locality === "local" ? 400 : 250,
    recentErrorRate: 0,
    estimatedCostMicros: locality === "cloud" ? 100 : 0,
    ...overrides,
  };
}

function input(overrides = {}) {
  return {
    sessionId: "session",
    turnId: 1,
    generation: 0,
    kind: "stt",
    preference: "auto",
    language: "en-US",
    requireStreaming: true,
    requireCancellation: true,
    networkOnline: true,
    deviceLoad: 0.2,
    allowAutomaticLocalFallback: true,
    allowAutomaticCloudFallback: true,
    candidates: [candidate("local", "local"), candidate("cloud", "cloud")],
    ...overrides,
  };
}

const explicitLocal = new VoiceProviderSelector().select(input({ preference: "local" }));
eq(explicitLocal.providerId, "local", "explicit local preference cannot upload to a faster cloud");

const explicitCloud = new VoiceProviderSelector().select(input({ preference: "cloud" }));
eq(explicitCloud.providerId, "cloud", "explicit cloud preference wins when fully consented");

for (const [field, value, reason] of [
  ["dataClassConsented", false, "consent"],
  ["credentialValid", false, "credential"],
  ["policyAllowed", false, "policy"],
]) {
  const cloud = candidate("cloud", "cloud", { [field]: value });
  const selected = new VoiceProviderSelector().select(input({ preference: "cloud", candidates: [candidate("local", "local"), cloud] }));
  eq(selected.providerId, "local", `invalid cloud ${reason} falls back locally without widening privacy`);
}

const offline = new VoiceProviderSelector().select(input({ preference: "cloud", networkOnline: false }));
eq(offline.providerId, "local", "offline cloud preference safely falls back local");

const noAutoCloud = new VoiceProviderSelector().select(input({ allowAutomaticCloudFallback: false }));
eq(noAutoCloud.providerId, "local", "automatic cloud selection requires its exact fallback consent");

let capabilityError;
try {
  new VoiceProviderSelector().select(input({ candidates: [candidate("batch", "local", { capabilities: { streaming: false } })] }));
} catch (error) {
  capabilityError = error;
}
ok(capabilityError instanceof VoiceProviderSelectionError, "missing required streaming capability fails closed");

const unhealthy = new VoiceProviderSelector().select(input({ candidates: [candidate("bad", "local", { healthState: "rate-limited" }), candidate("good", "local")] }));
eq(unhealthy.providerId, "good", "quota/rate health is excluded before scoring");
const openCircuit = new VoiceProviderSelector().select(input({ candidates: [candidate("bad", "local", { circuitState: "open" }), candidate("good", "local")] }));
eq(openCircuit.providerId, "good", "open circuit is excluded before scoring");

const cpuPressure = new VoiceProviderSelector().select(input({ deviceLoad: 1 }));
eq(cpuPressure.providerId, "cloud", "high local device load can tip an opted-in automatic choice to cloud");
const lowError = new VoiceProviderSelector().select(input({ candidates: [candidate("unstable", "local", { recentLatencyMs: 100, recentErrorRate: 0.9 }), candidate("steady", "local", { recentLatencyMs: 400 })] }));
eq(lowError.providerId, "steady", "recent errors outweigh a misleading low latency");

const selector = new VoiceProviderSelector();
const first = selector.select(input({ candidates: [candidate("a", "local"), candidate("b", "local", { recentLatencyMs: 900 })] }));
const pinned = selector.select(input({ candidates: [candidate("a", "local", { policyAllowed: false }), candidate("b", "local", { recentLatencyMs: 10 })] }));
eq(pinned.providerId, first.providerId, "selection remains pinned during one turn/generation");
ok(pinned.pinned, "reused turn selection is marked pinned");
const nextTurn = selector.select(input({ turnId: 2, candidates: [candidate("a", "local", { policyAllowed: false }), candidate("b", "local", { recentLatencyMs: 10 })] }));
eq(nextTurn.providerId, "b", "provider is reconsidered only at a turn boundary");
selector.releaseSession("session");
eq(selector.pinCount(), 0, "session completion releases selector pins");

for (let index = 0; index < 100; index++) {
  const local = candidate(`l${index}`, "local", { recentLatencyMs: (index * 37) % 1200, recentErrorRate: (index % 9) / 10 });
  const cloud = candidate(`c${index}`, "cloud", { dataClassConsented: index % 3 !== 0, recentLatencyMs: (index * 13) % 800 });
  const result = new VoiceProviderSelector().select(input({ sessionId: `property-${index}`, candidates: [local, cloud] }));
  const scored = result.candidates.find((item) => item.providerId === result.providerId);
  ok(scored && scored.eligible, "property: selector never chooses an ineligible provider");
}

report("provider-selector");
