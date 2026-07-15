const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  FakeStreamingStt,
  DeterministicProviderClock,
  VoiceProviderError,
} = loadTs("src/main/agent/voice/providers/testing/fakes.ts");
const {
  VOICE_PROVIDER_ERROR_CATEGORIES,
} = loadTs("src/main/agent/voice/providers/errors.ts");
const {
  captureError,
  collect,
  exerciseStreamContract,
  telemetryHasContentFields,
} = require("./provider-contract-suite.cjs");

const context = (generation = 0) => ({
  traceId: `trace-stt-${generation}`,
  sessionId: "session-stt",
  turnId: 41,
  generation,
  turnStartedAtMs: 1000,
});

async function* noFrames() {}
const input = (ctx) => ({ context: ctx, language: "en-US", frames: noFrames() });

(async () => {
  const telemetry = [];
  const clock = new DeterministicProviderClock(100);
  const happyProvider = new FakeStreamingStt({
    clock,
    onTelemetry: (event) => telemetry.push(event),
  });
  const happyAbort = new AbortController();
  const health = await happyProvider.checkHealth(context(), happyAbort.signal);
  eq(health.state, "healthy", "health reports healthy");
  eq(health.providerId, "fake-stt", "health is provider-labelled");

  const abortTelemetry = [];
  const abortProvider = new FakeStreamingStt({
    onTelemetry: (event) => abortTelemetry.push(event),
  });
  const abortController = new AbortController();

  const failureTelemetry = [];
  const injected = new VoiceProviderError({
    providerId: "fake-stt",
    kind: "stt",
    category: "network",
    message: "network unavailable",
    retryable: true,
  });
  const failureProvider = new FakeStreamingStt({
    failureAtIndex: 1,
    failure: injected,
    onTelemetry: (event) => failureTelemetry.push(event),
  });

  const exercised = await exerciseStreamContract({
    happy: {
      iterable: happyProvider.start(input(context()), happyAbort.signal),
    },
    abort: {
      iterable: abortProvider.start(input(context()), abortController.signal),
      controller: abortController,
    },
    failure: {
      iterable: failureProvider.start(input(context()), new AbortController().signal),
    },
    isFinal: (event) => event.type === "final",
  });

  eq(
    exercised.happyOutputs.map((event) => event.type),
    ["partial", "stable", "usage", "final"],
    "normalized STT events stream in order",
  );
  eq(exercised.finalCount, 1, "STT finalizes exactly once");
  ok(
    exercised.happyOutputs.every((event, index) => event.sequence === index),
    "STT sequences are monotonic",
  );
  eq(exercised.abortError.category, "cancelled", "abort is a typed cancellation");
  eq(exercised.failureError.category, "network", "injected typed failure survives");
  ok(exercised.failureError.retryable, "network failure preserves retryability");

  const streamMetric = telemetry.find((event) => event.operation === "stt");
  eq(streamMetric.outcome, "success", "success telemetry emitted");
  eq(streamMetric.firstOutputMs, 20, "first partial latency is deterministic");
  eq(streamMetric.elapsedMs, 65, "final latency is deterministic");
  eq(streamMetric.usage.audioInputMs, 600, "usage is normalized");
  ok(!telemetryHasContentFields(streamMetric), "telemetry contains no transcript/audio fields");
  eq(abortTelemetry.at(-1).outcome, "cancelled", "cancel telemetry emitted");
  eq(failureTelemetry.at(-1).errorCategory, "network", "error telemetry is categorized");

  const oldContext = context(-1);
  const lateTelemetry = [];
  const lateProvider = new FakeStreamingStt({
    script: [
      { type: "partial", transcript: "old", context: oldContext, delayMs: 1 },
      { type: "stable", transcript: "current", delayMs: 1 },
      { type: "final", transcript: "current", delayMs: 1 },
      { type: "final", transcript: "duplicate", delayMs: 1 },
    ],
    onTelemetry: (event) => lateTelemetry.push(event),
  });
  const lateOutputs = await collect(
    lateProvider.start(input(context()), new AbortController().signal),
  );
  eq(
    lateOutputs.map((event) => event.transcript),
    ["current", "current"],
    "old context and post-final events do not escape",
  );
  eq(lateTelemetry[0].lateOutputCount, 1, "old-context output counted without content");

  const protocolProvider = new FakeStreamingStt({
    script: [
      { type: "partial", transcript: "one", sequence: 1 },
      { type: "final", transcript: "two", sequence: 1 },
    ],
  });
  const protocolError = await captureError(
    protocolProvider.start(input(context()), new AbortController().signal),
  );
  eq(protocolError.category, "protocol", "out-of-order output is rejected");

  const incompleteProvider = new FakeStreamingStt({
    script: [{ type: "partial", transcript: "unfinished" }],
  });
  const incompleteError = await captureError(
    incompleteProvider.start(input(context()), new AbortController().signal),
  );
  eq(incompleteError.category, "invalid-response", "missing final is rejected");

  const errorEventTelemetry = [];
  const errorEventProvider = new FakeStreamingStt({
    script: [
      {
        type: "error",
        error: { category: "offline", retryable: true },
      },
    ],
    onTelemetry: (event) => errorEventTelemetry.push(event),
  });
  const errorEvents = await collect(
    errorEventProvider.start(input(context()), new AbortController().signal),
  );
  eq(errorEvents[0].error.category, "offline", "normalized STT error event is typed");
  eq(errorEventTelemetry[0].outcome, "error", "error event emits error telemetry");
  ok(!("message" in errorEvents[0].error), "error event excludes provider response content");

  const earlyTelemetry = [];
  const earlyProvider = new FakeStreamingStt({
    onTelemetry: (event) => earlyTelemetry.push(event),
  });
  const earlyIterator = earlyProvider
    .start(input(context()), new AbortController().signal)
    [Symbol.asyncIterator]();
  await earlyIterator.next();
  await earlyIterator.return();
  eq(earlyTelemetry[0].outcome, "cancelled", "consumer early-return closes as cancelled");

  const terminalTelemetry = [];
  const terminalProvider = new FakeStreamingStt({
    onTelemetry: (event) => terminalTelemetry.push(event),
  });
  const terminalIterator = terminalProvider
    .start(input(context()), new AbortController().signal)
    [Symbol.asyncIterator]();
  await terminalIterator.next();
  await terminalIterator.next();
  await terminalIterator.next();
  const terminal = await terminalIterator.next();
  eq(terminal.value.type, "final", "terminal output delivered before consumer return");
  await terminalIterator.return();
  eq(terminalTelemetry[0].outcome, "success", "terminal output wins over consumer return");

  const expectedCategories = [
    "configuration", "authentication", "unsupported-capability", "network",
    "offline", "rate-limit", "quota", "timeout", "provider", "server",
    "local-model", "local-resource", "cancelled", "protocol", "invalid-response",
  ];
  eq(VOICE_PROVIDER_ERROR_CATEGORIES, expectedCategories, "all required error categories exist");
  ok(!JSON.stringify(injected).includes("cause"), "serialized error excludes causes and response bodies");
  ok(happyProvider.capabilities.partialTranscripts, "STT advertises partial transcripts");
  eq(happyProvider.capabilities.locality, "local", "STT advertises locality");

  report("provider-contract-stt");
})();
