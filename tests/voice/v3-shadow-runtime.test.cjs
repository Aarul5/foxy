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
const { loadTs, ok, eq, report, ROOT } = require("./esbuild-load.cjs");
const { runMigrations } = loadTs("src/main/agent/db/migrate.ts");
const {
  VoiceV3ShadowRuntime,
} = loadTs("src/main/agent/session-v3/shadow-runtime.ts");

const dbPath = path.join(
  os.tmpdir(),
  `foxy-v3-shadow-runtime-${randomUUID()}.db`,
);

function cleanup() {
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

(async () => {
  try {
    let now = 1_700_000_000_000;
    const diagnostics = [];
    const ownedDb = new Database(dbPath);
    runMigrations(ownedDb);
    const runtime = await VoiceV3ShadowRuntime.attach({
      dbPath,
      sessionId: "shadow-session-1",
      policyVersion: "foxy-v3-shadow-v1",
      now: () => ++now,
      monotonicNow: () => now,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }, ownedDb);

    function observation(state, turnId, generation = 0) {
      now += 10;
      return {
        state,
        traceId: `trace-${turnId}-${generation}`,
        sessionId: "legacy-session-1",
        turnId,
        generation,
        enteredAtMs: now,
      };
    }

    let diagnostic = await runtime.observe(observation("idle", 0));
    ok(diagnostic.aligned, "idle shadow comparison accepts continuous target capture policy");
    eq(runtime.snapshot().capture, "stopped", "shadow does not invent capture before legacy listening");

    diagnostic = await runtime.observe(observation("listening", 1));
    ok(diagnostic.aligned, "legacy listening maps to live target capture and user floor");
    eq(runtime.snapshot().privacyMode, "local_monitor", "shadow session is metadata-only");
    diagnostic = await runtime.observe(observation("thinking", 1));
    ok(diagnostic.aligned, "legacy thinking maps to committed active generation");
    eq(runtime.snapshot().generation.currentId, 0, "first shadow response uses generation zero");
    diagnostic = await runtime.observe(observation("executing_tool", 1));
    eq(
      [diagnostic.aligned, diagnostic.category, diagnostic.severity],
      [true, "action_state_not_yet_projected", "info"],
      "unmodeled action state is an explicit informational gap",
    );
    diagnostic = await runtime.observe(observation("speaking", 1));
    ok(diagnostic.aligned, "legacy speaking maps to planned active playback");
    eq(runtime.snapshot().floor, "assistant", "speaking owns assistant floor");
    diagnostic = await runtime.observe(observation("interrupted", 1, 1));
    ok(diagnostic.aligned, "legacy interruption maps to cancellation generation advance");
    eq(runtime.snapshot().generation.currentId, 1, "interruption reserves replacement generation");
    eq(runtime.snapshot().turn.phase, "canceled", "interrupted shadow turn is terminal");
    diagnostic = await runtime.observe(observation("idle", 1, 1));
    ok(diagnostic.aligned, "post-interruption idle reconciles playback without effects");

    await runtime.observe(observation("listening", 2, 1));
    await runtime.observe(observation("thinking", 2, 1));
    eq(runtime.snapshot().generation.currentId, 1, "replacement turn consumes reserved generation");
    await runtime.observe(observation("speaking", 2, 1));
    diagnostic = await runtime.observe(observation("idle", 2, 1));
    ok(diagnostic.aligned, "normal second turn reaches aligned idle");
    eq(runtime.snapshot().generation.status, "completed", "normal response becomes terminal");

    const during = new Database(dbPath);
    eq(
      during.prepare("SELECT COUNT(*) AS n FROM effect_journal").get().n,
      0,
      "shadow decisions journal no provider, device, playback, or action effects",
    );
    const payloads = during
      .prepare("SELECT payload_json FROM session_events ORDER BY session_offset")
      .all()
      .map((row) => row.payload_json);
    ok(
      payloads.every(
        (payload) =>
          !/"transcript"\s*:|utterance text|rawAudio|pcm/i.test(payload),
      ),
      "shadow log contains lifecycle references, not transcript or audio content",
    );
    during.close();

    await runtime.dispose();
    const reopened = new Database(dbPath);
    eq(
      reopened
        .prepare("SELECT lifecycle FROM agent_sessions WHERE id = ?")
        .get("shadow-session-1").lifecycle,
      "closed",
      "disabling shadow mode closes its session cleanly",
    );
    reopened.close();
    ok(
      diagnostics.every((item) => item.severity !== "critical"),
      "normal shadow sequence produces no rollout-critical divergence",
    );

    const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
    const flags = fs.readFileSync(
      path.join(ROOT, "src/shared/voice-orchestration.ts"),
      "utf8",
    );
    ok(
      flags.includes("v3ShadowSession: false"),
      "shadow integration defaults off",
    );
    ok(
      main.includes('require(\\n              "./agent/session-v3/shadow-runtime"') ||
        main.includes('"./agent/session-v3/shadow-runtime"'),
      "main loads shadow runtime only through the gated lazy path",
    );
    ok(
      main.includes("voiceV3ShadowRuntime") &&
        main.includes(".observe(lastVoiceV3ShadowSnapshot)"),
      "legacy state callback mirrors metadata into shadow runtime",
    );

    cleanup();
    report("v3-shadow-runtime");
  } finally {
    cleanup();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
