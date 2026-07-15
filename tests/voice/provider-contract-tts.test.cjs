const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  FakeStreamingTts,
  DeterministicProviderClock,
  VoiceProviderError,
} = loadTs("src/main/agent/voice/providers/testing/fakes.ts");
const {
  captureError,
  collect,
  exerciseStreamContract,
  telemetryHasContentFields,
} = require("./provider-contract-suite.cjs");

const context = (generation = 0) => ({
  traceId: `trace-tts-${generation}`,
  sessionId: "session-tts",
  turnId: 42,
  generation,
  turnStartedAtMs: 2000,
});
const plan = (ctx) => ({
  context: ctx,
  segmentId: "segment-1",
  text: "private phrase that must never enter telemetry",
  voiceId: "fake-voice",
  locale: "en-US",
});

(async () => {
  const telemetry = [];
  const clock = new DeterministicProviderClock(200);
  const happyProvider = new FakeStreamingTts({
    clock,
    health: { state: "degraded", reason: "test degradation" },
    onTelemetry: (event) => telemetry.push(event),
  });
  const healthySignal = new AbortController();
  const health = await happyProvider.checkHealth(context(), healthySignal.signal);
  eq(health.state, "degraded", "health reports injected degraded state");
  eq(health.reason, "test degradation", "health reason is normalized");

  const abortTelemetry = [];
  const abortProvider = new FakeStreamingTts({
    onTelemetry: (event) => abortTelemetry.push(event),
  });
  const abortController = new AbortController();

  const failureTelemetry = [];
  const injected = new VoiceProviderError({
    providerId: "fake-tts",
    kind: "tts",
    category: "quota",
    message: "quota exhausted",
    retryable: false,
    retryAfterMs: 60000,
  });
  const failureProvider = new FakeStreamingTts({
    failureAtIndex: 1,
    failure: injected,
    onTelemetry: (event) => failureTelemetry.push(event),
  });

  const exercised = await exerciseStreamContract({
    happy: {
      iterable: happyProvider.synthesize(plan(context()), healthySignal.signal),
    },
    abort: {
      iterable: abortProvider.synthesize(plan(context()), abortController.signal),
      controller: abortController,
    },
    failure: {
      iterable: failureProvider.synthesize(plan(context()), new AbortController().signal),
    },
    isFinal: (frame) => frame.final,
  });

  eq(exercised.happyOutputs.length, 2, "TTS streams two frames");
  eq(exercised.finalCount, 1, "TTS finalizes exactly once");
  ok(
    exercised.happyOutputs.every((frame, index) => frame.sequence === index),
    "TTS frame sequences are monotonic",
  );
  ok(
    exercised.happyOutputs.every((frame) => frame.context.traceId === context().traceId),
    "turn context propagates to every audio frame",
  );
  eq(exercised.abortError.category, "cancelled", "TTS abort is typed");
  eq(exercised.failureError.category, "quota", "TTS injected failure survives");
  eq(exercised.failureError.retryAfterMs, 60000, "quota retry metadata survives");

  const streamMetric = telemetry.find((event) => event.operation === "tts");
  eq(streamMetric.firstOutputMs, 25, "first audio latency is deterministic");
  eq(streamMetric.elapsedMs, 45, "TTS completion latency is deterministic");
  eq(streamMetric.usage.audioOutputMs, 40, "TTS usage is normalized");
  ok(!telemetryHasContentFields(streamMetric), "telemetry contains no text/audio payload fields");
  ok(!JSON.stringify(streamMetric).includes("private phrase"), "speakable text is absent from telemetry");
  eq(abortTelemetry.at(-1).outcome, "cancelled", "TTS cancel telemetry emitted");
  eq(failureTelemetry.at(-1).errorCategory, "quota", "TTS failure telemetry categorized");

  const oldContext = context(-1);
  const lateProvider = new FakeStreamingTts({
    script: [
      { context: oldContext, data: new Uint8Array([9]), delayMs: 1 },
      { data: new Uint8Array([1]), delayMs: 1 },
      { data: new Uint8Array([2]), final: true, delayMs: 1 },
      { data: new Uint8Array([3]), final: true, delayMs: 1 },
    ],
  });
  const lateFrames = await collect(
    lateProvider.synthesize(plan(context()), new AbortController().signal),
  );
  eq(lateFrames.length, 2, "old context and post-final TTS frames do not escape");
  eq(Array.from(lateFrames[0].data), [1], "current audio remains intact");

  const incompleteProvider = new FakeStreamingTts({
    script: [{ data: new Uint8Array([1]), final: false }],
  });
  const incompleteError = await captureError(
    incompleteProvider.synthesize(plan(context()), new AbortController().signal),
  );
  eq(incompleteError.category, "invalid-response", "TTS missing final is rejected");

  const cancelledHealth = new AbortController();
  cancelledHealth.abort();
  let healthError = null;
  try {
    await happyProvider.checkHealth(context(), cancelledHealth.signal);
  } catch (error) {
    healthError = error;
  }
  eq(healthError.category, "cancelled", "health operation honors AbortSignal");
  eq(happyProvider.capabilities.voices[0].id, "fake-voice", "TTS advertises voices");
  eq(happyProvider.capabilities.sampleRates, [24000], "TTS advertises sample rates");

  report("provider-contract-tts");
})();
