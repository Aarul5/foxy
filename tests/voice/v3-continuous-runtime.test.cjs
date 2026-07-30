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
const { VoiceV3ContinuousRuntime } = loadTs(
  "src/main/agent/session-v3/continuous-runtime.ts",
);
const { sanitizeVoiceV3AcousticEvidence } = loadTs(
  "src/main/agent/voice/turn/acoustic-evidence.ts",
);

const dbPath = path.join(
  os.tmpdir(),
  `foxy-v3-continuous-runtime-${randomUUID()}.db`,
);

function cleanup() {
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

(async () => {
  try {
    let now = 1_700_000_000_000;
    let sourceSample = 0;
    let candidateSequence = 0;
    const diagnostics = [];
    const ownedDb = new Database(dbPath);
    runMigrations(ownedDb);
    const runtime = await VoiceV3ContinuousRuntime.attach(
      {
        dbPath,
        sessionId: "continuous-session-1",
        policyVersion: "foxy-v3-semantic-v1",
        now: () => ++now,
        monotonicNow: () => now,
        createId: () => `candidate-${++candidateSequence}`,
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      },
      ownedDb,
    );

    function evidence(overrides = {}) {
      const durationMs = 20;
      const samples = 320;
      const value = {
        schemaVersion: 3,
        sessionId: "continuous-session-1",
        mediaEpoch: 1,
        deviceEpoch: 0,
        sourceSampleStart: sourceSample,
        sourceSampleEnd: sourceSample + samples,
        durationMs,
        rms: 0.04,
        speechProbability: 0.9,
        echoRisk: "low",
        assistantSpeaking: false,
        occurredAtMs: ++now,
        ...overrides,
      };
      sourceSample += samples;
      return value;
    }

    async function feed(count, overrides) {
      for (let index = 0; index < count; index++) {
        await runtime.observeAcoustic(evidence(overrides));
      }
    }

    await feed(16);
    await feed(130, { rms: 0.001, speechProbability: 0.05 });
    eq(runtime.snapshot().capture, "live", "first evidence acknowledges continuous capture");
    eq(runtime.snapshot().speechCandidate, null, "no-transcript speech is discarded");
    eq(runtime.snapshot().turn.phase, "none", "discarded speech creates no user turn");

    await feed(4);
    eq(
      runtime.snapshot().speechCandidate.candidateId,
      "candidate-2",
      "actor projects local VAD candidate identity",
    );
    await runtime.observeTranscript({
      revision: {
        candidateId: "candidate-2",
        revisionId: "revision-2",
        contentRef: "content:revision-2",
        stability: 0.96,
        incompletePhrase: false,
        final: false,
        directedSpeechConfidence: 0.92,
        explicitCommandConfidence: 0.94,
        language: "en",
      },
      transcript: "what changed in this project",
      foregroundInteraction: true,
      continuationObserved: false,
      nonLexical: false,
    });
    await feed(12);
    await feed(33, { rms: 0.001, speechProbability: 0.05 });
    const state = runtime.snapshot();
    eq(state.turn.phase, "committed", "semantic endpoint commits through the actor");
    eq(state.turn.intent.status, "adjudicated", "intent is durably adjudicated");
    eq(state.turn.intent.classification, "conversation", "explicit command remains conversation input");
    eq(
      state.turn.intent.actionPermission,
      "candidate_only",
      "actor permits only a later bounded action candidate",
    );
    eq(state.generation.status, "idle", "W06 never starts model/provider effects");

    const during = new Database(dbPath);
    eq(
      during.prepare("SELECT COUNT(*) AS n FROM effect_journal").get().n,
      0,
      "semantic shadow path launches no device, model, playback, or action effects",
    );
    const payloads = during
      .prepare("SELECT payload_json FROM session_events ORDER BY session_offset")
      .all()
      .map((row) => row.payload_json);
    ok(
      payloads.every(
        (payload) =>
          !payload.includes("what changed in this project") &&
          !/\"(?:pcm|audio|waveform)\"/i.test(payload),
      ),
      "canonical session log contains references and decisions, not transcript or audio",
    );
    during.close();

    const rawAttempt = {
      ...evidence(),
      pcm: new Float32Array(320),
      transcript: "secret",
    };
    const sanitized = sanitizeVoiceV3AcousticEvidence(rawAttempt);
    ok(sanitized, "valid bounded acoustic metadata is accepted");
    ok(!("pcm" in sanitized) && !("transcript" in sanitized), "unknown content fields are stripped");
    eq(
      sanitizeVoiceV3AcousticEvidence({
        ...rawAttempt,
        sourceSampleEnd: rawAttempt.sourceSampleStart,
      }),
      undefined,
      "empty or regressing sample ranges fail closed",
    );

    const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
    const renderer = fs.readFileSync(
      path.join(ROOT, "src/notch-renderer/notch.tsx"),
      "utf8",
    );
    const preload = fs.readFileSync(path.join(ROOT, "src/preload.ts"), "utf8");
    ok(
      main.includes("VOICE_V3_ACOUSTIC_EVIDENCE") &&
        main.includes("voiceV3SemanticEligible"),
      "main gates acoustic evidence on the semantic rollout and active session",
    );
    ok(
      renderer.includes("voiceV3AcousticEvidence(evidence)") &&
        !renderer.includes("voiceV3AcousticEvidence(owned.frame"),
      "renderer sends local features, never an owned PCM frame",
    );
    ok(
      preload.includes("voiceV3AcousticEvidence") &&
        preload.includes("VoiceV3AcousticEvidence"),
      "preload exposes a typed one-way acoustic evidence channel",
    );
    ok(
      diagnostics.some(
        (item) =>
          item.kind === "intent_decision" &&
          item.actionPermission === "candidate_only",
      ),
      "content-free semantic decision is observable",
    );

    await runtime.dispose();
    const reopened = new Database(dbPath);
    eq(
      reopened
        .prepare("SELECT lifecycle FROM agent_sessions WHERE id = ?")
        .get("continuous-session-1").lifecycle,
      "closed",
      "semantic rollout shutdown closes its actor session",
    );
    reopened.close();
    cleanup();
    report("v3-continuous-runtime");
  } finally {
    cleanup();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
