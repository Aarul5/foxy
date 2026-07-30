const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { V3ProviderRoutePlanner } = loadTs(
  "src/main/agent/voice/routing/v3-provider-route.ts",
);

function candidate(providerId, locality, overrides = {}) {
  return {
    providerId,
    kind: "model",
    locality,
    policyAllowed: true,
    consented: true,
    available: true,
    healthy: true,
    streaming: true,
    cancellable: true,
    supportedDataClasses: ["public", "internal", "sensitive"],
    priority: 0,
    ...overrides,
  };
}

function request(overrides = {}) {
  return {
    sessionId: "session-routing-1",
    scopeId: "turn-1",
    kind: "model",
    preference: "auto",
    dataClass: "sensitive",
    requireStreaming: true,
    requireCancellation: true,
    allowLocal: true,
    allowCloud: true,
    cloudConsented: true,
    candidates: [
      candidate("local-primary", "local", { priority: 10 }),
      candidate("local-secondary", "local"),
      candidate("cloud-primary", "cloud", { priority: 100 }),
    ],
    ...overrides,
  };
}

function throws(fn, pattern, message) {
  try {
    fn();
    ok(false, message);
  } catch (error) {
    ok(pattern.test(String(error && error.message)), message);
  }
}

const firstPlanner = new V3ProviderRoutePlanner();
const pinned = firstPlanner.pin(request());
eq(pinned.providerId, "local-primary", "auto route prefers local privacy");
eq(
  firstPlanner.pin(request()),
  pinned,
  "repeated routing returns the immutable route pin",
);
ok(
  /^[a-f0-9]{64}$/.test(pinned.policyHash),
  "route pin binds a canonical policy hash",
);
eq(
  firstPlanner.fallback(request(), {
    outputCommitted: false,
    sideEffectCommitted: false,
  }).providerId,
  "local-secondary",
  "fallback is bounded to an unvisited provider",
);
throws(
  () =>
    firstPlanner.fallback(request(), {
      outputCommitted: false,
      sideEffectCommitted: false,
    }),
  /No V3 provider route satisfies policy/,
  "fallback never widens a local operation to cloud",
);

const cloudPlanner = new V3ProviderRoutePlanner();
const cloudRequest = request({
  preference: "cloud",
  candidates: [
    candidate("cloud-first", "cloud", { priority: 20 }),
    candidate("local-safe", "local"),
  ],
});
eq(
  cloudPlanner.pin(cloudRequest).providerId,
  "cloud-first",
  "explicitly consented cloud preference is honored",
);
eq(
  cloudPlanner.fallback(cloudRequest, {
    outputCommitted: false,
    sideEffectCommitted: false,
  }).providerId,
  "local-safe",
  "fallback may narrow cloud data handling to local",
);

const noConsent = new V3ProviderRoutePlanner();
eq(
  noConsent.pin(
    request({
      cloudConsented: false,
      candidates: [
        candidate("cloud-blocked", "cloud"),
        candidate("local-allowed", "local"),
      ],
    }),
  ).providerId,
  "local-allowed",
  "cloud provider is ineligible without operation consent",
);

const committed = new V3ProviderRoutePlanner();
const committedRequest = request();
committed.pin(committedRequest);
committed.markOutputCommitted(committedRequest);
throws(
  () =>
    committed.fallback(committedRequest, {
      outputCommitted: false,
      sideEffectCommitted: false,
    }),
  /immutable after observable commit/,
  "observable provider output closes the fallback boundary",
);

const changedPolicy = new V3ProviderRoutePlanner();
const originalPolicyRequest = request({ scopeId: "turn-policy" });
changedPolicy.pin(originalPolicyRequest);
throws(
  () =>
    changedPolicy.fallback(
      { ...originalPolicyRequest, allowCloud: false },
      { outputCommitted: false, sideEffectCommitted: false },
    ),
  /cannot change pinned policy/,
  "fallback cannot mutate the operation privacy policy",
);

const sideEffect = new V3ProviderRoutePlanner();
const sideEffectRequest = request({ scopeId: "turn-side-effect" });
sideEffect.pin(sideEffectRequest);
sideEffect.markSideEffectCommitted(sideEffectRequest);
throws(
  () =>
    sideEffect.fallback(sideEffectRequest, {
      outputCommitted: false,
      sideEffectCommitted: false,
    }),
  /immutable after observable commit/,
  "committed side effects close the fallback boundary",
);

report("v3-provider-routing");
