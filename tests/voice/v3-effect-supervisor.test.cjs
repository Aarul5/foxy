const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  EffectSupervisor,
  hashSessionEffectProposal,
} = loadTs("src/main/agent/session-v3/effect-supervisor.ts");

class FakeEffectStore {
  constructor(effects) {
    this.effects = new Map(effects.map((effect) => [effect.effectId, effect]));
    this.operations = [];
  }

  async listNonterminalEffects(sessionId) {
    return [...this.effects.values()].filter(
      (effect) =>
        effect.sessionId === sessionId &&
        ["requested", "running", "cancel_requested"].includes(effect.state),
    );
  }

  async markEffectStarted(effectId, startedAt) {
    const effect = this.require(effectId);
    if (effect.state !== "requested") throw new Error("invalid start");
    this.operations.push(`start:${effectId}`);
    return this.update(effectId, {
      state: "running",
      startedAt,
      updatedAt: startedAt,
    });
  }

  async requestEffectCancellation(effectId, requestedAt) {
    const effect = this.require(effectId);
    if (effect.state === "cancel_requested") return effect;
    if (!["requested", "running"].includes(effect.state)) {
      throw new Error("invalid cancel");
    }
    this.operations.push(`cancel:${effectId}`);
    return this.update(effectId, {
      state: "cancel_requested",
      cancelRequestedAt: requestedAt,
      updatedAt: requestedAt,
    });
  }

  async finishEffect(input) {
    const effect = this.require(input.effectId);
    this.operations.push(`finish:${input.effectId}:${input.state}`);
    return this.update(input.effectId, {
      state: input.state,
      finishedAt: input.finishedAt,
      outcomeCategory: input.outcomeCategory,
      resultRef: input.resultRef || null,
      updatedAt: input.finishedAt,
    });
  }

  require(effectId) {
    const effect = this.effects.get(effectId);
    if (!effect) throw new Error(`missing ${effectId}`);
    return effect;
  }

  update(effectId, patch) {
    const next = { ...this.require(effectId), ...patch };
    this.effects.set(effectId, next);
    return next;
  }
}

function storedEffect(effectId, sessionId, input, generationId, state = "requested") {
  return {
    effectId,
    sessionId,
    turnId: "turnId" in input ? input.turnId : null,
    generationId,
    kind: input.kind,
    state,
    inputHash: hashSessionEffectProposal(input),
    deadlineAt: 10_000,
    startedAt: state === "running" ? 500 : null,
    cancelRequestedAt: null,
    finishedAt: null,
    outcomeCategory: null,
    resultRef: null,
    updatedAt: state === "running" ? 500 : 100,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

(async () => {
  let generation = 1;
  let now = 1_000;
  const late = deferred();
  const runnerCalls = [];
  const quarantined = [];
  const supervisorErrors = [];

  const staleInput = {
    kind: "provider.model.start",
    turnId: "turn-stale",
    generationId: 0,
  };
  const targetInput = {
    kind: "speaker.flush",
    generationId: 0,
    reason: "confirmed_interruption",
  };
  const lateInput = {
    kind: "provider.model.start",
    turnId: "turn-late",
    generationId: 1,
  };
  const cancelInput = {
    kind: "provider.model.start",
    turnId: "turn-cancel",
    generationId: 2,
  };
  const recoveryRequestedInput = { kind: "device.start_capture" };
  const recoveryRunningInput = {
    kind: "provider.model.start",
    turnId: "turn-recovery",
    generationId: 4,
  };

  const store = new FakeEffectStore([
    storedEffect("effect-stale", "session-1", staleInput, 0),
    storedEffect("effect-target", "session-1", targetInput, 0),
    storedEffect("effect-late", "session-1", lateInput, 1),
    storedEffect("effect-cancel", "session-1", cancelInput, 2),
    storedEffect(
      "effect-recovery-requested",
      "session-recovery",
      recoveryRequestedInput,
      null,
    ),
    storedEffect(
      "effect-recovery-running",
      "session-recovery",
      recoveryRunningInput,
      4,
      "running",
    ),
  ]);
  const supervisor = new EffectSupervisor({
    store,
    now: () => now,
    runners: [
      {
        kind: "provider.model.start",
        generationPolicy: "current",
        async run(input, { signal }) {
          runnerCalls.push(input.turnId);
          if (input.turnId === "turn-late") return late.promise;
          if (input.turnId === "turn-cancel") {
            return new Promise((resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => reject(new Error("aborted")),
                { once: true },
              );
            });
          }
          return { outcomeCategory: "model_complete" };
        },
      },
      {
        kind: "speaker.flush",
        generationPolicy: "target",
        async run() {
          runnerCalls.push("speaker-flush");
          return { outcomeCategory: "flushed" };
        },
      },
      {
        kind: "device.start_capture",
        generationPolicy: "session",
        async run() {
          runnerCalls.push("capture-start");
        },
      },
    ],
    onQuarantined: (effect, reason) =>
      quarantined.push(`${effect.effectId}:${reason}`),
    onSupervisorError: (effectId, error) =>
      supervisorErrors.push(`${effectId}:${error}`),
  });
  const authority = { currentGenerationId: () => generation };

  let launch = supervisor.launch(
    store.require("effect-stale"),
    staleInput,
    authority,
  );
  await launch.completed;
  eq(
    store.require("effect-stale").state,
    "canceled",
    "stale current-generation effect never starts",
  );
  ok(!runnerCalls.includes("turn-stale"), "stale model runner is not invoked");
  eq(
    quarantined,
    ["effect-stale:stale_before_start"],
    "stale-before-start quarantine is observable",
  );

  launch = supervisor.launch(
    store.require("effect-target"),
    targetInput,
    authority,
  );
  await launch.completed;
  eq(
    store.require("effect-target").state,
    "succeeded",
    "target-generation flush runs after generation advanced",
  );
  ok(runnerCalls.includes("speaker-flush"), "target flush runner is invoked");

  launch = supervisor.launch(
    store.require("effect-late"),
    lateInput,
    authority,
  );
  await launch.started;
  generation = 2;
  late.resolve({ outcomeCategory: "late_model_result" });
  await launch.completed;
  eq(
    store.require("effect-late").state,
    "canceled",
    "late model completion is quarantined after generation advances",
  );
  ok(
    quarantined.includes("effect-late:late_result"),
    "late-result quarantine is observable",
  );

  launch = supervisor.launch(
    store.require("effect-cancel"),
    cancelInput,
    authority,
  );
  await launch.started;
  now = 1_100;
  await supervisor.cancelGeneration(2, "confirmed_interruption");
  await launch.completed;
  eq(
    store.require("effect-cancel").state,
    "canceled",
    "generation cancellation aborts active current-generation work",
  );
  const cancelIndex = store.operations.indexOf("cancel:effect-cancel");
  const finishIndex = store.operations.indexOf(
    "finish:effect-cancel:canceled",
  );
  ok(
    cancelIndex >= 0 && cancelIndex < finishIndex,
    "durable cancel request precedes terminal cancellation",
  );

  now = 1_200;
  const recovered = await supervisor.recoverNonterminal("session-recovery");
  eq(
    recovered.map((effect) => [effect.effectId, effect.state]),
    [
      ["effect-recovery-requested", "canceled"],
      ["effect-recovery-running", "unknown"],
    ],
    "recovery never blindly re-executes nonterminal effects",
  );
  eq(supervisorErrors, [], "supervisor completes without hidden journal errors");

  await supervisor.dispose();
  report("v3-effect-supervisor");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
