const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { createProviderEffectRunner } = loadTs(
  "src/main/agent/session-v3/provider-effects.ts",
);

function effect(kind, generationId = 4) {
  return {
    effectId: `effect-${kind}`,
    sessionId: "session-provider-1",
    turnId: "turn-1",
    generationId,
    kind,
    state: "running",
    inputHash: "a".repeat(64),
    deadlineAt: 10000,
    startedAt: 1,
    cancelRequestedAt: null,
    finishedAt: null,
    outcomeCategory: null,
    resultRef: null,
    updatedAt: 1,
  };
}

function modelInput(requestId = "model-request-1") {
  return {
    kind: "provider.model.start",
    requestId,
    turnId: "turn-1",
    generationId: 4,
    routeId: "route-model-1",
    providerId: "model-provider",
    contextRef: "context-turn-1",
  };
}

(async () => {
  let generation = 4;
  const delivered = [];
  const quarantined = [];
  let lateEmit;
  const port = {
    kind: "provider.model.start",
    async execute(input, context, emit) {
      lateEmit = emit;
      ok(
        input.contextRef === "context-turn-1" && !context.signal.aborted,
        "adapter receives only its typed pinned request",
      );
      ok(
        await emit({
          schemaVersion: 3,
          requestId: input.requestId,
          routeId: input.routeId,
          outputKind: "model_delta",
          sequence: 0,
          resultRef: "model-delta-0",
          final: false,
        }),
        "current contiguous model delta is accepted",
      );
      generation = 5;
      ok(
        !(await emit({
          schemaVersion: 3,
          requestId: input.requestId,
          routeId: input.routeId,
          outputKind: "model_delta",
          sequence: 1,
          resultRef: "model-delta-stale",
          final: false,
        })),
        "generation is checked before every streaming delta",
      );
      return { outcomeCategory: "stream-ended" };
    },
  };
  const runner = createProviderEffectRunner(port, {
    currentGenerationId: () => generation,
    deliver: (output) => delivered.push(output),
    onQuarantined: (output, reason) =>
      quarantined.push(`${output.resultRef}:${reason}`),
  });
  const controller = new AbortController();
  await runner.run(modelInput(), {
    effect: effect("provider.model.start"),
    signal: controller.signal,
  });
  eq(
    delivered.map((item) => item.resultRef),
    ["model-delta-0"],
    "only authoritative provider output crosses the effect boundary",
  );
  ok(
    quarantined.includes("model-delta-stale:stale_generation"),
    "stale generation output is diagnosably quarantined",
  );
  ok(
    !(await lateEmit({
      schemaVersion: 3,
      requestId: "model-request-1",
      routeId: "route-model-1",
      outputKind: "model_delta",
      sequence: 1,
      resultRef: "model-delta-late",
      final: false,
    })),
    "provider callbacks cannot emit after effect completion",
  );
  ok(
    quarantined.includes("model-delta-late:after_terminal"),
    "late callback rejection has a stable reason",
  );

  generation = 4;
  const validationReasons = [];
  const validating = createProviderEffectRunner(
    {
      kind: "provider.model.start",
      async execute(input, context, emit) {
        await emit({
          schemaVersion: 3,
          requestId: "wrong-request",
          routeId: input.routeId,
          outputKind: "model_delta",
          sequence: 0,
          resultRef: "wrong-identity",
          final: false,
        });
        await emit({
          schemaVersion: 3,
          requestId: input.requestId,
          routeId: input.routeId,
          outputKind: "model_final",
          sequence: 0,
          resultRef: "wrong-final-marker",
          final: false,
        });
        await emit({
          schemaVersion: 3,
          requestId: input.requestId,
          routeId: input.routeId,
          outputKind: "tts_audio",
          sequence: 0,
          resultRef: "wrong-kind",
          final: false,
        });
        await emit({
          schemaVersion: 3,
          requestId: input.requestId,
          routeId: input.routeId,
          outputKind: "model_delta",
          sequence: 1,
          resultRef: "wrong-sequence",
          final: false,
        });
        context.signal.throwIfAborted();
      },
    },
    {
      currentGenerationId: () => generation,
      deliver: () => {
        throw new Error("invalid output must not be delivered");
      },
      onQuarantined: (output, reason) =>
        validationReasons.push(`${output.resultRef}:${reason}`),
    },
  );
  await validating.run(modelInput("model-request-validation"), {
    effect: effect("provider.model.start"),
    signal: new AbortController().signal,
  });
  eq(
    validationReasons,
    [
      "wrong-identity:invalid_identity",
      "wrong-final-marker:invalid_final_marker",
      "wrong-kind:invalid_output_kind",
      "wrong-sequence:invalid_sequence",
    ],
    "identity, type, and sequence checks fail closed before delivery",
  );

  const abortedReasons = [];
  const abortedController = new AbortController();
  abortedController.abort("test");
  const aborted = createProviderEffectRunner(
    {
      kind: "provider.asr.start",
      async execute(input, context, emit) {
        ok(
          !(await emit({
            schemaVersion: 3,
            requestId: input.requestId,
            routeId: input.routeId,
            outputKind: "asr_revision",
            sequence: 0,
            resultRef: "asr-after-abort",
            final: false,
          })),
          "aborted provider output is rejected",
        );
      },
    },
    {
      currentGenerationId: () => generation,
      deliver: () => {
        throw new Error("aborted output must not be delivered");
      },
      onQuarantined: (output, reason) => abortedReasons.push(reason),
    },
  );
  await aborted.run(
    {
      kind: "provider.asr.start",
      requestId: "asr-request-1",
      candidateId: "candidate-1",
      routeId: "route-asr-1",
      providerId: "asr-provider",
      inputRef: "audio-range-1",
    },
    {
      effect: effect("provider.asr.start", null),
      signal: abortedController.signal,
    },
  );
  eq(abortedReasons, ["aborted"], "abort rejection is explicit");

  report("v3-provider-effects");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
