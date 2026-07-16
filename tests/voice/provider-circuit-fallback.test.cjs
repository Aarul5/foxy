const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { ProfileProviderCircuitBreaker } = loadTs(
  "src/main/agent/voice/providers/provider-circuit-breaker.ts",
);
const { ProviderFallbackBudget } = loadTs(
  "src/main/agent/voice/providers/provider-fallback.ts",
);
const { VoiceProviderError } = loadTs("src/main/agent/voice/providers/errors.ts");

let now = 100;
const breaker = new ProfileProviderCircuitBreaker({ now: () => now, threshold: 3, cooldownMs: 1000 });
const a = { providerId: "openai", profileId: "work@1", kind: "stt" };
const b = { providerId: "openai", profileId: "personal@1", kind: "stt" };
breaker.recordFailure(a, new VoiceProviderError({ providerId: "openai", kind: "stt", category: "authentication", message: "revoked" }));
eq(breaker.snapshot(a).state, "open", "authentication failure opens the exact profile/leg circuit immediately");
eq(breaker.snapshot(a).retryAtMs, undefined, "authentication circuit waits for credential change, not timer probes");
eq(breaker.snapshot(b).state, "closed", "one credential profile cannot poison another");

const quota = { providerId: "openai", profileId: "quota@1", kind: "tts" };
breaker.recordFailure(quota, new VoiceProviderError({ providerId: "openai", kind: "tts", category: "quota", message: "quota", retryAfterMs: 4000 }));
breaker.recordFailure(quota, new VoiceProviderError({ providerId: "openai", kind: "tts", category: "quota", message: "quota", retryAfterMs: 4000 }));
eq(breaker.snapshot(quota).state, "open", "weighted quota failures open the circuit");
eq(breaker.snapshot(quota).retryAtMs, 4100, "provider retry-after controls the probe boundary");
now = 4200;
ok(!breaker.beginProbe(quota, true), "half-open probes are forbidden during active turns");
ok(breaker.beginProbe(quota, false), "eligible maintenance probe enters half-open outside a turn");
breaker.finishProbe(quota, true);
eq(breaker.snapshot(quota).state, "closed", "successful probe closes and resets the circuit");
eq(breaker.snapshot(quota).weightedFailures, 0, "successful probe clears weighted failures");

const rotated = { ...a, profileId: "work@2" };
eq(breaker.snapshot(rotated).state, "closed", "credential revision creates a clean circuit identity");
breaker.profileChanged("openai", "work@1", "stt");
eq(breaker.snapshot(a).state, "closed", "explicit profile rotation clears only the matching circuit");

const budget = new ProviderFallbackBudget({ maxAttempts: 2, allowLocalFallback: true, allowCloudFallback: false });
ok(budget.claim({ providerId: "cloud", locality: "cloud", eligible: true, consented: true }, false), "primary provider consumes one attempt");
ok(budget.claim({ providerId: "local", locality: "local", eligible: true, consented: true }, true), "allowed local fallback consumes the second attempt");
ok(!budget.claim({ providerId: "cloud", locality: "cloud", eligible: true, consented: true }, true), "visited provider cannot create a fallback cycle");
ok(!budget.claim({ providerId: "third", locality: "local", eligible: true, consented: true }, true), "attempt budget prevents retry storms");
eq(budget.attempts(), 2, "only claimed providers count as attempts");

const privateBudget = new ProviderFallbackBudget({ allowLocalFallback: false, allowCloudFallback: true });
ok(privateBudget.claim({ providerId: "local-primary", locality: "local", eligible: true, consented: true }, false), "primary is allowed by the selector policy");
ok(!privateBudget.claim({ providerId: "cloud-fallback", locality: "cloud", eligible: true, consented: false }, true), "cloud fallback cannot bypass exact data-class consent");
const cloudBudget = new ProviderFallbackBudget({ allowLocalFallback: true, allowCloudFallback: true });
cloudBudget.claim({ providerId: "local", locality: "local", eligible: true, consented: true }, false);
ok(cloudBudget.claim({ providerId: "cloud", locality: "cloud", eligible: true, consented: true }, true), "explicitly allowed and consented cloud fallback is possible");

report("provider-circuit-fallback");
