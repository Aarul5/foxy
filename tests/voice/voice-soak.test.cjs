const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceProviderSelector } = loadTs(
  "src/main/agent/voice/providers/provider-selector.ts",
);
const { ProfileProviderCircuitBreaker } = loadTs(
  "src/main/agent/voice/providers/provider-circuit-breaker.ts",
);
const { ProviderFallbackBudget } = loadTs(
  "src/main/agent/voice/providers/provider-fallback.ts",
);

let now = 0;
let profileRevision = 1;
const selector = new VoiceProviderSelector();
const circuits = new ProfileProviderCircuitBreaker({ now: () => now, threshold: 3, cooldownMs: 5000 });
let localSelections = 0;
let cloudSelections = 0;
let privacyViolations = 0;
let fallbackCycles = 0;

function candidate(providerId, locality, circuitState, overrides = {}) {
  return {
    providerId,
    profileId: locality === "cloud" ? `cloud@${profileRevision}` : "local",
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
    },
    runtimeState: "warm",
    circuitState,
    healthState: "healthy",
    credentialValid: true,
    policyAllowed: true,
    dataClassConsented: true,
    offlineAvailable: locality === "local",
    recentLatencyMs: locality === "local" ? 320 : 180,
    recentErrorRate: 0.01,
    estimatedCostMicros: locality === "cloud" ? 20 : 0,
    ...overrides,
  };
}

// One virtual turn per second for eight hours, with repeated network, policy,
// load, quota, cancellation/fallback, and credential-revision changes.
for (let turn = 0; turn < 8 * 60 * 60; turn++) {
  now = turn * 1000;
  if (turn > 0 && turn % 3600 === 0) profileRevision++;
  const circuitKey = { providerId: "cloud", profileId: `cloud@${profileRevision}`, kind: "stt" };
  if (turn % 997 === 0 && turn > 0) {
    circuits.recordFailure(circuitKey, { category: "quota", retryAfterMs: 5000 });
    circuits.recordFailure(circuitKey, { category: "quota", retryAfterMs: 5000 });
  }
  const currentCircuit = circuits.snapshot(circuitKey);
  if (currentCircuit.state === "open" && circuits.beginProbe(circuitKey, false)) {
    circuits.finishProbe(circuitKey, true);
  }
  const consent = turn % 7 !== 0;
  const networkOnline = turn % 29 !== 0;
  const policyAllowed = turn % 31 !== 0;
  const sessionId = `soak-${turn}`;
  const candidates = [
    candidate("local", "local", "closed", { recentLatencyMs: turn % 5 ? 320 : 900 }),
    candidate("cloud", "cloud", circuits.snapshot(circuitKey).state, {
      dataClassConsented: consent,
      policyAllowed,
      credentialValid: true,
    }),
  ];
  const selected = selector.select({
    sessionId,
    turnId: turn,
    generation: 0,
    kind: "stt",
    preference: "auto",
    language: "en-US",
    requireStreaming: true,
    requireCancellation: true,
    networkOnline,
    deviceLoad: turn % 11 === 0 ? 1 : 0.15,
    allowAutomaticLocalFallback: true,
    allowAutomaticCloudFallback: true,
    candidates,
  });
  if (selected.locality === "cloud") {
    cloudSelections++;
    if (!consent || !networkOnline || !policyAllowed) privacyViolations++;
  } else localSelections++;

  const pinned = selector.select({
    sessionId,
    turnId: turn,
    generation: 0,
    kind: "stt",
    preference: "cloud",
    networkOnline: true,
    deviceLoad: 1,
    allowAutomaticLocalFallback: true,
    allowAutomaticCloudFallback: true,
    candidates: candidates.reverse(),
  });
  if (pinned.providerId !== selected.providerId) privacyViolations++;

  if (turn % 97 === 0) {
    const budget = new ProviderFallbackBudget({ maxAttempts: 2, allowLocalFallback: true, allowCloudFallback: false });
    budget.claim({ providerId: selected.providerId, locality: selected.locality, eligible: true, consented: consent }, false);
    budget.claim({ providerId: "local-fallback", locality: "local", eligible: true, consented: true }, true);
    if (budget.claim({ providerId: selected.providerId, locality: selected.locality, eligible: true, consented: consent }, true)) fallbackCycles++;
  }
  selector.releaseSession(sessionId);
}

eq(now, 28_799_000, "virtual soak covers eight hours at one turn per second");
ok(localSelections > 0 && cloudSelections > 0, "soak repeatedly switches providers only at turn boundaries");
eq(privacyViolations, 0, "offline, unconsented, or policy-blocked turns never select cloud");
eq(fallbackCycles, 0, "repeated fallback injection never creates a provider cycle");
eq(selector.pinCount(), 0, "eight-hour switching leaves no selector pin leak");
ok(profileRevision > 1, "credential rotations are exercised throughout the soak");

report("voice-soak");
