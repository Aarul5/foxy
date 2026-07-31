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
const { VoiceV3ContinuousRuntime } = loadTs(
  "src/main/agent/session-v3/continuous-runtime.ts",
);

const dbPath = path.join(
  os.tmpdir(),
  `foxy-v3-live-default-${randomUUID()}.db`,
);

function cleanup() {
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function runner(kind, effects) {
  return {
    kind,
    generationPolicy:
      kind.startsWith("device.") ? "session" : "target",
    async run(input) {
      effects.push(input);
      return { outcomeCategory: "test-complete" };
    },
  };
}

(async () => {
  let runtime;
  try {
    let now = 1_800_000_000_000;
    const effects = [];
    const executed = [];
    const decisions = [];
    const db = new Database(dbPath);
    runMigrations(db);
    runtime = await VoiceV3ContinuousRuntime.attach(
      {
        dbPath,
        sessionId: "v3-live-session",
        policyVersion: "foxy-v3-live-default-v1",
        now: () => ++now,
        monotonicNow: () => now,
        effectRunners: [
          runner("device.start_capture", effects),
          runner("device.stop_capture", effects),
          runner("speaker.flush", effects),
          runner("speaker.resume", effects),
          runner("generation.abort", effects),
        ],
        executeConversationTurn: async (turn) => {
          executed.push(turn);
          return { resultRef: `result-${turn.generationId}` };
        },
        onTurnDecision: (decision) => decisions.push(decision),
      },
      db,
    );
    await runtime.observeAcoustic({
      schemaVersion: 3,
      sessionId: "v3-live-session",
      mediaEpoch: 1,
      deviceEpoch: 0,
      sourceSampleStart: 0,
      sourceSampleEnd: 320,
      durationMs: 20,
      rms: 0.001,
      speechProbability: 0.01,
      echoRisk: "low",
      assistantSpeaking: false,
      occurredAtMs: ++now,
    });

    await runtime.observeTranscriptWindow({
      transcript: "what changed in the project",
      durationMs: 1_200,
      duringAssistantSpeech: false,
      foregroundInteraction: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    eq(decisions[0].classification, "conversation", "engaged speech needs no wake word");
    eq(executed.length, 1, "actor-issued model effect executes the admitted turn");
    eq(
      runtime.snapshot().generation.status,
      "active",
      "generation remains authoritative until playback completion",
    );

    await runtime.observeTranscriptWindow({
      transcript: "yeah",
      durationMs: 420,
      duringAssistantSpeech: true,
      foregroundInteraction: true,
    });
    eq(decisions.length, 1, "backchannel does not open a replacement turn");
    eq(executed.length, 1, "backchannel does not start another model effect");

    await runtime.observeTranscriptWindow({
      transcript: "wait, use the other file",
      durationMs: 1_250,
      duringAssistantSpeech: true,
      foregroundInteraction: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    ok(
      effects.some((effect) => effect.kind === "speaker.flush"),
      "confirmed interruption flushes playback as an actor-owned effect",
    );
    ok(
      effects.some((effect) => effect.kind === "generation.abort"),
      "confirmed interruption aborts the prior generation",
    );
    eq(executed.length, 2, "interruption opens exactly one replacement turn");

    await runtime.observePlaybackLifecycle({
      type: "completed",
      occurredAtMs: ++now,
    });
    eq(runtime.snapshot().generation.status, "completed", "playback completion closes generation");
    eq(runtime.snapshot().turn.phase, "completed", "playback completion closes turn");

    await runtime.dispose();
    cleanup();
    report("v3-live-default");
  } catch (error) {
    console.error(error);
    await runtime?.dispose().catch(() => {});
    cleanup();
    process.exit(1);
  }
})();
