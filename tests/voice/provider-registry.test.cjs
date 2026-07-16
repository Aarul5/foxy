const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceProviderRegistry } = loadTs(
  "src/main/agent/voice/providers/provider-registry.ts",
);

const context = {
  traceId: "registry-trace",
  sessionId: "registry-session",
  turnId: 3,
  generation: 0,
  turnStartedAtMs: 10,
};

async function collect(iterable) {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values;
}

function input() {
  return {
    context,
    frames: (async function* () {})(),
  };
}

(async () => {
  let now = 100;
  let warmCalls = 0;
  let restartCalls = 0;
  let disposeCalls = 0;
  let healthCalls = 0;
  let healthState = "healthy";
  let shouldFail = false;
  const stateChanges = [];
  const stt = {
    capabilities: {
      id: "registry-stt",
      kind: "stt",
      locality: "local",
      streaming: false,
      cancellable: true,
      languages: ["en-US"],
      sampleRates: [16000],
      encodings: ["pcm_f32le"],
      supportsResume: false,
    },
    runtime: "installed",
    getRuntimeState() {
      return this.runtime;
    },
    async warmup() {
      warmCalls++;
      await Promise.resolve();
      this.runtime = "warm";
    },
    async restart() {
      restartCalls++;
      await Promise.resolve();
      this.runtime = "warm";
    },
    dispose() {
      disposeCalls++;
    },
    async checkHealth(_context, signal) {
      healthCalls++;
      if (signal.aborted) throw new Error("cancelled");
      return {
        providerId: "registry-stt",
        kind: "stt",
        state: healthState,
        checkedAtMs: now,
      };
    },
    async *start(_input, signal) {
      if (signal.aborted) throw new Error("cancelled");
      if (shouldFail) throw new Error("worker crashed");
      yield {
        type: "final",
        context,
        sequence: 0,
        transcript: "ok",
      };
    },
  };
  const tts = {
    capabilities: {
      id: "registry-tts",
      kind: "tts",
      locality: "local",
      streaming: true,
      cancellable: true,
      languages: ["en-US"],
      sampleRates: [24000],
      encodings: ["wav"],
      supportsResume: false,
    },
    async checkHealth() {
      return {
        providerId: "registry-tts",
        kind: "tts",
        state: "degraded",
        checkedAtMs: now,
      };
    },
    async *synthesize() {
      yield {
        type: "audio",
        context,
        segmentId: "segment",
        sequence: 0,
        timestampMs: now,
        durationMs: 1,
        sampleRate: 24000,
        channels: 1,
        encoding: "wav",
        data: new Uint8Array([1]),
        final: true,
      };
    },
  };

  const registry = new VoiceProviderRegistry({
    now: () => now,
    failureThreshold: 2,
    circuitCooldownMs: 50,
    onStateChange: (snapshot) => stateChanges.push(snapshot),
  });
  registry.register(stt);
  registry.register(tts);
  eq(warmCalls, 0, "registration is lazy and does not warm a model");
  eq(registry.list().map((item) => item.providerId), ["registry-stt", "registry-tts"], "registry lists stable IDs in registration order");
  eq(registry.getSnapshot("registry-stt").runtimeState, "installed", "cold provider reports installed");

  const health = await registry.checkHealth("registry-stt", context, new AbortController().signal);
  eq(health.state, "healthy", "startup health delegates without warm-up");
  eq(warmCalls, 0, "health check does not force expensive model load");
  eq(healthCalls, 1, "health provider called exactly once");
  await Promise.all([registry.warmup("registry-stt"), registry.warmup("registry-stt")]);
  eq(warmCalls, 1, "registry coalesces concurrent warm-up");
  eq(registry.getSnapshot("registry-stt").runtimeState, "warm", "registry reports warm lifecycle");

  const outputs = await collect(
    registry.startStt("registry-stt", input(), new AbortController().signal),
  );
  eq(outputs[0].transcript, "ok", "registry preserves successful provider output");
  eq(registry.getSnapshot("registry-stt").consecutiveFailures, 0, "success keeps the circuit clean");

  let kindError;
  try {
    registry.getStt("registry-tts");
  } catch (error) {
    kindError = error;
  }
  eq(kindError.category, "configuration", "registry rejects a provider on the wrong leg");
  let duplicateError;
  try {
    registry.register(stt);
  } catch (error) {
    duplicateError = error;
  }
  ok(duplicateError.message.includes("already registered"), "duplicate stable IDs are rejected");

  shouldFail = true;
  await collect(
    registry.startStt("registry-stt", input(), new AbortController().signal),
  ).catch(() => null);
  await registry.whenIdle();
  eq(restartCalls, 1, "first worker crash schedules one supervised restart");
  eq(registry.getSnapshot("registry-stt").restartCount, 1, "successful restart is observable");
  eq(registry.getSnapshot("registry-stt").circuitState, "closed", "one failure stays below threshold");

  await collect(
    registry.startStt("registry-stt", input(), new AbortController().signal),
  ).catch(() => null);
  eq(registry.getSnapshot("registry-stt").circuitState, "open", "failure threshold opens the circuit");
  eq(registry.getSnapshot("registry-stt").retryAtMs, 150, "open circuit records a retry boundary");
  const blockedHealth = await registry.checkHealth("registry-stt", context, new AbortController().signal);
  eq(blockedHealth.state, "unavailable", "open circuit suppresses premature health calls");
  eq(healthCalls, 1, "open circuit does not hammer the provider");

  now = 151;
  let halfOpenError;
  try {
    registry.getStt("registry-stt");
  } catch (error) {
    halfOpenError = error;
  }
  eq(halfOpenError.category, "local-resource", "half-open provider requires an explicit probe");
  healthState = "authentication-required";
  await registry.checkHealth("registry-stt", context, new AbortController().signal);
  eq(registry.getSnapshot("registry-stt").circuitState, "open", "failed half-open probe reopens the circuit");
  eq(registry.getSnapshot("registry-stt").retryAtMs, 201, "failed probe advances the retry boundary");
  now = 202;
  try {
    registry.getStt("registry-stt");
  } catch {}
  healthState = "healthy";
  shouldFail = false;
  await registry.checkHealth("registry-stt", context, new AbortController().signal);
  eq(registry.getSnapshot("registry-stt").circuitState, "closed", "successful half-open health closes the circuit");
  eq(registry.getSnapshot("registry-stt").consecutiveFailures, 0, "successful probe resets failures");

  const cancelled = new AbortController();
  cancelled.abort();
  await collect(registry.startStt("registry-stt", input(), cancelled.signal)).catch(() => null);
  eq(registry.getSnapshot("registry-stt").consecutiveFailures, 0, "caller cancellation does not poison circuit health");

  const snapshot = registry.getSnapshot("registry-stt");
  snapshot.capabilities.languages.push("mutated");
  ok(!registry.getSnapshot("registry-stt").capabilities.languages.includes("mutated"), "registry snapshots are defensive copies");
  ok(stateChanges.length >= 8, "lifecycle and circuit transitions are observable");
  registry.dispose();
  eq(disposeCalls, 1, "registry disposes each managed worker");
  let disposedError;
  try {
    registry.list();
    registry.getSnapshot("registry-stt");
  } catch (error) {
    disposedError = error;
  }
  ok(disposedError.message.includes("disposed"), "disposed registry rejects new access");

  let recoveryRestarts = 0;
  const recoveryRegistry = new VoiceProviderRegistry();
  recoveryRegistry.register({
    ...stt,
    capabilities: { ...stt.capabilities, id: "recovering-streaming-stt", streaming: true },
    runtime: "installed",
    async warmup() {
      this.runtime = "failed";
      throw new Error("cold start failed");
    },
    async restart() {
      recoveryRestarts++;
      this.runtime = "warm";
    },
  });
  await recoveryRegistry.warmup("recovering-streaming-stt").catch(() => {});
  await recoveryRegistry.whenIdle();
  const recovered = recoveryRegistry.getSnapshot("recovering-streaming-stt");
  eq(recoveryRestarts, 1, "failed warm-up receives one supervised restart");
  eq(recovered.runtimeState, "warm", "successful restart restores warm runtime state");
  eq(recovered.consecutiveFailures, 1, "restart preserves one failure until a real operation succeeds");
  eq(recovered.circuitState, "closed", "successful restart closes the circuit");
  recoveryRegistry.dispose();
  report("provider-registry");
})();
