const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
if (!process.versions.electron) {
  const { spawnSync } = require("child_process");
  const electronPath = require("electron");
  const child = spawnSync(electronPath, [__filename], {
    stdio: "inherit",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  process.exit(child.status ?? 1);
}
const Database = require("better-sqlite3");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { runMigrations } = loadTs("src/main/agent/db/migrate.ts");
const {
  SqliteSessionEventStore,
} = loadTs("src/main/agent/session-v3/event-store.ts");
const {
  EffectSupervisor,
} = loadTs("src/main/agent/session-v3/effect-supervisor.ts");
const {
  SessionActor,
} = loadTs("src/main/agent/session-v3/session-actor.ts");

const SESSION_ID = "session-actor-1";
const POLICY = "policy-v1";
const dbPath = path.join(
  os.tmpdir(),
  `foxy-v3-session-actor-${randomUUID()}.db`,
);
let db;

function cleanup() {
  if (db && db.open) db.close();
  db = null;
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function route(kind, scope) {
  return {
    routeId: `route-${kind}-${scope}`,
    pinKey: `pin-${kind}-${scope}`,
    kind,
    providerId: `${kind}-provider`,
    locality: "local",
    policyHash: "b".repeat(64),
  };
}

(async () => {
  try {
    db = new Database(dbPath);
    runMigrations(db);
    const store = new SqliteSessionEventStore(db);
    let clock = 1_700_000_000_000;
    let commandSequence = 0;
    const runnerOrder = [];
    const effectDurability = [];
    const published = [];
    const observerErrors = [];
    const effectErrors = [];
    const modelStarted = deferred();

    const runners = [
      {
        kind: "device.start_capture",
        generationPolicy: "session",
        async run(input, { effect }) {
          effectDurability.push(
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM effect_journal WHERE effect_id = ?",
              )
              .get(effect.effectId).n,
          );
          runnerOrder.push("capture-start");
          return { outcomeCategory: "capture_requested" };
        },
      },
      {
        kind: "provider.model.start",
        generationPolicy: "current",
        async run(input, { effect, signal }) {
          effectDurability.push(
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM effect_journal WHERE effect_id = ?",
              )
              .get(effect.effectId).n,
          );
          runnerOrder.push(`model-start:${input.generationId}`);
          modelStarted.resolve();
          return new Promise((resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                runnerOrder.push(`model-aborted:${input.generationId}`);
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
        },
      },
      {
        kind: "speaker.flush",
        generationPolicy: "target",
        async run(input, { effect }) {
          effectDurability.push(
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM effect_journal WHERE effect_id = ?",
              )
              .get(effect.effectId).n,
          );
          runnerOrder.push(`speaker-flush:${input.generationId}`);
          return { outcomeCategory: "flushed" };
        },
      },
      {
        kind: "generation.abort",
        generationPolicy: "target",
        async run(input, { effect }) {
          effectDurability.push(
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM effect_journal WHERE effect_id = ?",
              )
              .get(effect.effectId).n,
          );
          runnerOrder.push(`generation-abort:${input.generationId}`);
          return { outcomeCategory: "abort_dispatched" };
        },
      },
    ];
    const supervisor = new EffectSupervisor({
      store,
      runners,
      now: () => clock,
      onSupervisorError: (effectId, error) =>
        effectErrors.push(`${effectId}:${error}`),
    });
    const actor = await SessionActor.create({
      sessionId: SESSION_ID,
      policyVersion: POLICY,
      policySnapshotId: "policy-snapshot-1",
      store,
      effects: supervisor,
      now: () => clock,
      publish: async (event, projection) => {
        const persisted = db
          .prepare(
            "SELECT COUNT(*) AS n FROM session_events WHERE event_id = ?",
          )
          .get(event.eventId).n;
        published.push({
          eventId: event.eventId,
          offset: event.sessionOffset,
          projectedOffset: projection.lastOffset,
          persisted,
        });
      },
      onObserverError: (eventId, error) =>
        observerErrors.push(`${eventId}:${error}`),
      onEffectError: (effectId, error) =>
        effectErrors.push(`${effectId}:${error}`),
    });

    function command(kind, payload, options = {}) {
      commandSequence += 1;
      clock += 10;
      return {
        schemaVersion: 3,
        commandId: options.commandId || `command-${commandSequence}`,
        sessionId: SESSION_ID,
        traceId: options.traceId || "trace-actor-1",
        policyVersion: POLICY,
        actor: options.actor || "session",
        kind,
        observedGenerationId: options.observedGenerationId,
        monotonicMs: clock - 1_700_000_000_000,
        occurredAt: clock,
        payload,
      };
    }

    const openCommand = command(
      "session.open",
      { privacyMode: "engaged", listeningMode: "continuous" },
      { commandId: "command-open", actor: "renderer" },
    );
    let result = await actor.dispatch(openCommand);
    ok(result.accepted, "actor accepts continuous engaged-session open");
    await actor.drain();
    eq(actor.getSnapshot().lifecycle, "open", "actor projection follows committed open");
    ok(
      runnerOrder.includes("capture-start"),
      "effect starts after its intent is durable",
    );
    ok(
      published.every(
        (item) =>
          item.persisted === 1 &&
          item.offset === item.projectedOffset,
      ),
      "publication observes committed event and matching projection offset",
    );

    const publishedAfterOpen = published.length;
    result = await actor.dispatch(openCommand);
    ok(result.accepted && result.deduplicated, "in-flight actor command cache deduplicates retry");
    eq(
      published.length,
      publishedAfterOpen,
      "deduplicated command is not published twice",
    );
    const commandCollision = await actor.dispatch({
      ...openCommand,
      payload: { privacyMode: "muted", listeningMode: "continuous" },
    });
    eq(commandCollision.accepted, false, "same command ID with changed intent is rejected");
    eq(commandCollision.reason, "command_id_conflict", "command collision is explicit");

    await actor.dispatch(
      command(
        "capture.started",
        { deviceEpoch: 1, sourceSample: 0 },
        { actor: "renderer" },
      ),
    );
    const speechCommand = command(
      "speech.candidate.start",
      {
        candidateId: "candidate-1",
        deviceEpoch: 1,
        sourceSample: 100,
        echoRisk: "low",
      },
      { actor: "vad" },
    );
    const endpointCandidateCommand = command(
      "endpoint.candidate",
      {
        candidateId: "candidate-1",
        transcriptRevisionId: "revision-1",
        confidence: 0.9,
      },
      { actor: "turn_detector" },
    );
    const concurrent = await Promise.all([
      actor.dispatch(speechCommand),
      actor.dispatch(endpointCandidateCommand),
    ]);
    ok(
      concurrent.every((item) => item.accepted),
      "mailbox serializes concurrently submitted dependent commands",
    );

    const endpointCommitCommand = command(
      "endpoint.commit",
      {
        candidateId: "candidate-1",
        turnId: "turn-1",
        transcriptRevisionId: "revision-1",
        contentRef: "content:turn-1",
      },
      { actor: "turn_detector" },
    );
    await actor.dispatch(endpointCommitCommand);
    await actor.dispatch(
      command(
        "intent.adjudicate",
        {
          turnId: "turn-1",
          decisionId: "decision-1",
          classification: "conversation",
          confidence: 0.95,
          reason: "engaged_explicit_command",
          explicitCommand: true,
          actionPermission: "candidate_only",
        },
        { actor: "turn_detector" },
      ),
    );
    await actor.dispatch(
      command("generation.start", {
        turnId: "turn-1",
        requestId: "model-request-1",
        contextRef: "context:turn-1",
        route: route("model", "turn-1"),
      }),
    );
    await modelStarted.promise;
    eq(
      actor.getSnapshot().generation.status,
      "active",
      "model effect runs under committed active generation",
    );
    await actor.dispatch(
      command(
        "provider.output",
        {
          requestId: "model-request-1",
          routeId: "route-model-turn-1",
          outputKind: "model_delta",
          sequence: 0,
          resultRef: "model-result-1",
          final: false,
        },
        { actor: "model", observedGenerationId: 0 },
      ),
    );

    await actor.dispatch(
      command(
        "utterance.plan",
        {
          turnId: "turn-1",
          utteranceId: "utterance-1",
          generationId: 0,
          textRef: "text:utterance-1",
          textHash: "a".repeat(64),
          textLength: 20,
          totalSamples: 1_000,
          requestId: "tts-request-1",
          route: route("tts", "utterance-1"),
        },
        { actor: "tts", observedGenerationId: 0 },
      ),
    );
    await actor.dispatch(
      command(
        "utterance.align",
        {
          utteranceId: "utterance-1",
          generationId: 0,
          alignmentId: "alignment-1",
          precision: "exact",
          segments: [
            {
              textStart: 0,
              textEnd: 20,
              sampleStart: 0,
              sampleEnd: 1_000,
            },
          ],
        },
        { actor: "tts", observedGenerationId: 0 },
      ),
    );
    await actor.dispatch(
      command(
        "audio.schedule",
        {
          utteranceId: "utterance-1",
          generationId: 0,
          chunkSequence: 0,
          sourceSampleRate: 24_000,
          sourceSampleStart: 0,
          sourceSampleCount: 1_000,
          contentHash: "c".repeat(64),
        },
        { actor: "tts", observedGenerationId: 0 },
      ),
    );
    await actor.dispatch(
      command(
        "playback.started",
        {
          utteranceId: "utterance-1",
          generationId: 0,
          deviceEpoch: 1,
          sourceSample: 0,
          ackSequence: 0,
          chunkSequence: 0,
          contentHash: "c".repeat(64),
          confidence: "scheduler_estimate",
        },
        { actor: "speaker", observedGenerationId: 0 },
      ),
    );
    await actor.dispatch(
      command(
        "speech.candidate.start",
        {
          candidateId: "candidate-interrupt",
          deviceEpoch: 1,
          sourceSample: 500,
          echoRisk: "low",
        },
        { actor: "vad", observedGenerationId: 0 },
      ),
    );
    result = await actor.dispatch(
      command(
        "overlap.classify",
        {
          candidateId: "candidate-interrupt",
          classification: "interruption",
          reason: "continued_correction_clause",
        },
        { actor: "turn_detector", observedGenerationId: 0 },
      ),
    );
    ok(result.accepted, "actor accepts confirmed semantic interruption");
    await actor.drain();
    eq(
      actor.getSnapshot().generation.currentId,
      1,
      "actor advances cancellation generation before effect completion",
    );
    eq(actor.getSnapshot().turn.phase, "canceled", "interrupted turn is terminal");
    const flushIndex = runnerOrder.indexOf("speaker-flush:0");
    const abortIndex = runnerOrder.indexOf("model-aborted:0");
    ok(
      flushIndex >= 0 && flushIndex < abortIndex,
      "speaker flush invocation begins before provider generation abort",
    );
    ok(
      runnerOrder.includes("generation-abort:0"),
      "targeted abort control effect runs after generation advances",
    );
    ok(
      effectDurability.length >= 4 &&
        effectDurability.every((count) => count === 1),
      "every runner observes its durable effect intent before invocation",
    );
    const effectStates = db
      .prepare(
        `SELECT kind, state FROM effect_journal
         ORDER BY rowid`,
      )
      .all();
    ok(
      effectStates.some(
        (item) =>
          item.kind === "provider.model.start" &&
          item.state === "canceled",
      ),
      "canceled provider effect is durably terminal",
    );
    ok(
      effectStates.some(
        (item) => item.kind === "speaker.flush" && item.state === "succeeded",
      ),
      "flush effect is durably terminal",
    );
    eq(observerErrors, [], "ordered publication has no observer errors");
    eq(effectErrors, [], "effect supervision has no hidden errors");

    const beforeRecovery = actor.getSnapshot();
    const eventCountBeforeRecovery = db
      .prepare("SELECT COUNT(*) AS n FROM session_events")
      .get().n;
    await actor.dispose();
    await supervisor.dispose();

    const recoverySupervisor = new EffectSupervisor({
      store,
      runners: [],
      now: () => clock,
    });
    const recoveredActor = await SessionActor.recover({
      sessionId: SESSION_ID,
      policyVersion: POLICY,
      policySnapshotId: "policy-snapshot-1",
      store,
      effects: recoverySupervisor,
      now: () => clock,
    });
    eq(
      recoveredActor.getSnapshot(),
      beforeRecovery,
      "recovered actor deterministically rebuilds authoritative state",
    );
    result = await recoveredActor.dispatch(endpointCommitCommand);
    ok(
      result.accepted && result.deduplicated,
      "post-restart retry resolves from durable causation identity",
    );
    eq(
      db.prepare("SELECT COUNT(*) AS n FROM session_events").get().n,
      eventCountBeforeRecovery,
      "durable command retry appends no duplicate events",
    );

    await recoveredActor.dispose();
    await recoverySupervisor.dispose();
    cleanup();
    report("v3-session-actor");
  } finally {
    cleanup();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
