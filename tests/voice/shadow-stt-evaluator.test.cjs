const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { evaluateShadowStt } = loadTs("src/main/agent/voice/providers/stt/shadow-stt-evaluator.ts");

(async () => {
  let shadowRuns = 0;
  const disabledMetrics = [];
  const disabled = await evaluateShadowStt({
    internalModeEnabled: false,
    explicitConsent: true,
    primaryProviderId: "local",
    shadowProviderId: "cloud",
    primary: async () => "authoritative primary",
    shadow: async () => { shadowRuns++; return "shadow"; },
    signal: new AbortController().signal,
    onMetric: (metric) => disabledMetrics.push(metric),
  });
  eq(disabled, "authoritative primary", "primary result controls conversation");
  eq(shadowRuns, 0, "default-off mode never invokes shadow provider");
  eq(disabledMetrics.length, 0, "disabled shadow emits no metric");

  const denied = await evaluateShadowStt({
    internalModeEnabled: true,
    explicitConsent: false,
    primaryProviderId: "local",
    shadowProviderId: "cloud",
    primary: async () => "primary",
    shadow: async () => { shadowRuns++; return "shadow"; },
    signal: new AbortController().signal,
    onMetric: () => {},
  });
  eq(denied, "primary", "missing consent preserves primary result");
  eq(shadowRuns, 0, "missing consent makes cloud shadow impossible");

  const metrics = [];
  const compared = await evaluateShadowStt({
    internalModeEnabled: true,
    explicitConsent: true,
    primaryProviderId: "local",
    shadowProviderId: "cloud",
    primary: async () => "Meet Sam at ten",
    shadow: async () => "Meet Sam at 10",
    signal: new AbortController().signal,
    onMetric: (metric) => metrics.push(metric),
  });
  await new Promise((resolve) => setImmediate(resolve));
  eq(compared, "Meet Sam at ten", "shadow cannot replace primary content");
  eq(metrics[0].outcome, "compared", "consented internal mode emits comparison");
  eq(metrics[0].primaryTokenCount, 4, "only numeric primary token count escapes scope");
  ok(metrics[0].normalizedEditDistance > 0, "numeric disagreement is measured");
  ok(!JSON.stringify(metrics).includes("Meet"), "metrics contain no transcript content");

  report("shadow-stt-evaluator");
})().catch((error) => { console.error(error); process.exit(1); });
