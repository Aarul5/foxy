const fs = require("fs");
const os = require("os");
const path = require("path");
const { createHash, randomUUID } = require("crypto");
if (!process.versions.electron) {
  const { spawnSync } = require("child_process");
  const electronPath = require("electron");
  const child = spawnSync(electronPath, [__filename], {
    stdio: "inherit",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  process.exit(child.status ?? 1);
}

const {
  loadTs,
  ok,
  eq,
  report,
  ROOT,
} = require("./esbuild-load.cjs");
const {
  evaluateVoiceV3ReleaseReadiness,
  parseVoiceV3ReleaseEvidence,
  VoiceV3ReleaseGuard,
} = loadTs(
  "src/main/agent/voice/release-readiness/v3-release-readiness.ts",
);
const {
  VOICE_LEGACY_COMPATIBILITY_COMPONENTS,
  assertVoiceLegacyRetirementAllowed,
} = loadTs(
  "src/main/agent/voice/release-readiness/legacy-compatibility-manifest.ts",
);
const {
  VoiceV3RuntimeComposition,
} = loadTs(
  "src/main/agent/voice/voice-v3-runtime.ts",
);
const { VoiceDiagnostics } = loadTs(
  "src/main/agent/voice/observability/voice-diagnostics.ts",
);
const { VoiceRolloutController } = loadTs(
  "src/main/agent/voice/rollout/rollout-controller.ts",
);
const {
  DEFAULT_VOICE_FEATURE_FLAGS,
} = loadTs("src/shared/voice-orchestration.ts");
const Database = require("better-sqlite3");
const { runMigrations } = loadTs(
  "src/main/agent/db/migrate.ts",
);

const NOW = 2_000_000_000_000;
let sequence = 0;
function hash(value) {
  return createHash("sha256")
    .update(value)
    .digest("hex");
}
function evidence(
  kind,
  {
    releaseId = "release-1",
    outcome = "pass",
    completedAt = NOW - 1_000 + ++sequence,
    expiresAt = NOW + 60_000,
  } = {},
) {
  return {
    schemaVersion: 1,
    evidenceId: `evidence-${++sequence}`,
    kind,
    releaseId,
    outcome,
    artifactHash: hash(
      `${kind}:${releaseId}:${sequence}`,
    ),
    scopeHash: hash(`scope:${kind}`),
    startedAt: completedAt - 100,
    completedAt,
    expiresAt,
    measurements: {
      cases: 10,
      failures: outcome === "pass" ? 0 : 1,
    },
  };
}
async function rejects(factory, pattern, message) {
  try {
    await factory();
    ok(false, message);
  } catch (error) {
    ok(
      pattern.test(String(error?.message)),
      message,
    );
  }
}

(async () => {
  const empty =
    evaluateVoiceV3ReleaseReadiness([], NOW);
  eq(
    empty.stage,
    "blocked",
    "no evidence can never imply release readiness",
  );
  ok(
    !empty.canaryEligible &&
      !empty.conversationGaEligible &&
      !empty.writeActionsEligible &&
      !empty.legacyRetirementAllowed,
    "all release authorities start fail-closed",
  );
  ok(
    empty.missing.includes(
      "physical_device_matrix",
    ) &&
      empty.missing.includes(
        "stable_release_cycle:2",
      ) &&
      empty.missing.includes(
        "product_retirement_approval",
      ),
    "missing physical, stable-cycle, and product evidence is explicit",
  );

  const canaryEvidence = [
    evidence("automated_regression"),
    evidence("privacy_adversarial"),
    evidence("action_adversarial"),
    evidence("rollback_drill"),
  ];
  const canary =
    evaluateVoiceV3ReleaseReadiness(
      canaryEvidence,
      NOW,
    );
  eq(
    canary.stage,
    "canary_eligible",
    "local adversarial and rollback proof permits only a canary",
  );
  ok(
    canary.canaryEligible &&
      !canary.conversationGaEligible,
    "unit/integration proof cannot promote itself to GA",
  );

  const conversationEvidence = [
    ...canaryEvidence,
    evidence("clean_machine_package"),
    evidence("physical_device_matrix"),
    evidence("acoustic_corpus"),
    evidence("accessibility_matrix"),
    evidence("continuous_soak"),
    evidence("chaos_recovery"),
    evidence("continuous_canary"),
  ];
  const withoutCycles =
    evaluateVoiceV3ReleaseReadiness(
      conversationEvidence,
      NOW,
    );
  eq(
    withoutCycles.stage,
    "canary_eligible",
    "otherwise complete evidence still waits for two stable release cycles",
  );

  const stableEvidence = [
    ...conversationEvidence,
    evidence("stable_release_cycle", {
      releaseId: "release-1",
    }),
    evidence("stable_release_cycle", {
      releaseId: "release-2",
    }),
  ];
  const conversationGa =
    evaluateVoiceV3ReleaseReadiness(
      stableEvidence,
      NOW,
    );
  eq(
    conversationGa.stage,
    "conversation_ga_eligible",
    "two distinct stable cycles unlock conversation GA only",
  );
  ok(
    conversationGa.conversationGaEligible &&
      !conversationGa.writeActionsEligible,
    "action canary remains independent from conversation GA",
  );

  const fullGaEvidence = [
    ...stableEvidence,
    evidence("actions_canary", {
      releaseId: "release-2",
    }),
  ];
  const fullGa =
    evaluateVoiceV3ReleaseReadiness(
      fullGaEvidence,
      NOW,
    );
  eq(
    fullGa.stage,
    "full_ga_eligible",
    "separate action canary unlocks the write family",
  );
  ok(
    fullGa.writeActionsEligible &&
      !fullGa.legacyRetirementAllowed,
    "full GA still cannot silently remove compatibility",
  );

  const retirementEvidence = [
    ...fullGaEvidence,
    evidence("product_retirement_approval", {
      releaseId: "release-2",
    }),
  ];
  const retirement =
    evaluateVoiceV3ReleaseReadiness(
      retirementEvidence,
      NOW,
    );
  eq(
    retirement.stage,
    "legacy_retirement_eligible",
    "explicit product approval after full GA unlocks retirement",
  );
  ok(
    retirement.legacyRetirementAllowed,
    "retirement authority is an explicit derived fact",
  );

  const duplicateCycle =
    evaluateVoiceV3ReleaseReadiness(
      [
        ...conversationEvidence,
        evidence("stable_release_cycle", {
          releaseId: "same-release",
        }),
        evidence("stable_release_cycle", {
          releaseId: "same-release",
        }),
      ],
      NOW,
    );
  eq(
    duplicateCycle.stableReleaseCycles,
    1,
    "two records for one release never count as two stable cycles",
  );

  const failedLatest =
    evaluateVoiceV3ReleaseReadiness(
      [
        ...retirementEvidence,
        evidence("physical_device_matrix", {
          outcome: "fail",
          completedAt: NOW - 400,
          expiresAt: NOW + 60_000,
        }),
      ],
      NOW,
    );
  ok(
    !failedLatest.conversationGaEligible &&
      failedLatest.failed.includes(
        "physical_device_matrix",
      ),
    "latest failed physical evidence revokes release authority",
  );

  const staleLatest =
    evaluateVoiceV3ReleaseReadiness(
      [
        ...retirementEvidence,
        evidence("continuous_canary", {
          completedAt: NOW - 500,
          expiresAt: NOW - 1,
        }),
      ],
      NOW,
    );
  ok(
    !staleLatest.conversationGaEligible &&
      staleLatest.stale.includes(
        "continuous_canary",
      ),
    "expired canary evidence revokes release authority",
  );

  await rejects(
    () =>
      Promise.resolve(
        parseVoiceV3ReleaseEvidence({
          ...evidence("automated_regression"),
          notes: "raw user transcript must not be stored",
        }),
      ),
    /unbounded field/i,
    "release evidence rejects arbitrary text/content fields",
  );
  await rejects(
    () =>
      Promise.resolve(
        parseVoiceV3ReleaseEvidence({
          ...evidence("automated_regression"),
          measurements: {
            transcript: "secret",
          },
        }),
      ),
    /measurements/i,
    "measurements allow bounded numbers only",
  );
  const duplicateIdentity =
    evidence("automated_regression");
  await rejects(
    () =>
      Promise.resolve(
        evaluateVoiceV3ReleaseReadiness(
          [duplicateIdentity, duplicateIdentity],
          NOW,
        ),
      ),
    /duplicate/i,
    "duplicate evidence identity is rejected rather than double-counted",
  );
  const futureEvidence = [
    ...retirementEvidence.filter(
      (item) =>
        item.kind !== "physical_device_matrix",
    ),
    evidence("physical_device_matrix", {
      completedAt: NOW + 1,
      expiresAt: NOW + 60_000,
    }),
  ];
  const future =
    evaluateVoiceV3ReleaseReadiness(
      futureEvidence,
      NOW,
    );
  ok(
    !future.conversationGaEligible &&
      future.stale.includes(
        "physical_device_matrix",
      ),
    "future-dated evidence cannot grant release authority",
  );

  const blockedGuard = new VoiceV3ReleaseGuard(
    [],
    () => NOW,
  );
  await rejects(
    () =>
      Promise.resolve(
        blockedGuard.assertLegacyRetirementAllowed(),
      ),
    /incomplete/i,
    "empty evidence guard blocks retirement",
  );
  const readyGuard = new VoiceV3ReleaseGuard(
    retirementEvidence,
    () => NOW,
  );
  readyGuard.assertContinuousCanaryAllowed();
  readyGuard.assertWriteActionsAllowed();
  readyGuard.assertLegacyRetirementAllowed();
  ok(true, "complete evidence satisfies every explicit guard");

  eq(
    VOICE_LEGACY_COMPATIBILITY_COMPONENTS.length,
    7,
    "compatibility inventory is explicit and reviewable",
  );
  ok(
    VOICE_LEGACY_COMPATIBILITY_COMPONENTS
      .filter((component) => component.emergencyFallback)
      .every((component) =>
        fs.existsSync(
          path.join(ROOT, component.modulePath),
        ),
      ),
    "emergency fallback files remain present before retirement approval",
  );
  await rejects(
    () =>
      Promise.resolve(
        assertVoiceLegacyRetirementAllowed(
          ["legacy-voice-session"],
          empty,
        ),
      ),
    /blocked/i,
    "compatibility manifest cannot be retired under blocked readiness",
  );
  assertVoiceLegacyRetirementAllowed(
    [
      "legacy-confirm-proposal",
      "legacy-wake-route",
    ],
    retirement,
  );
  ok(true, "approved readiness accepts an exact known retirement set");

  const compositionSource = fs.readFileSync(
    path.join(
      ROOT,
      "src/main/agent/voice/voice-v3-runtime.ts",
    ),
    "utf8",
  );
  for (const forbidden of [
    /from\s+["'][^"']*voice-session/u,
    /import\s+\{[^}]*ConversationManager/u,
    /import\s+\{[^}]*ManagedVoiceSession/u,
    /from\s+["'][^"']*turn-context/u,
    /from\s+["'][^"']*wake-route/u,
    /from\s+["'][^"']*compatibility-proposal/u,
  ]) {
    ok(
      !forbidden.test(compositionSource),
      `V3 composition excludes legacy dependency pattern ${forbidden}`,
    );
  }
  const mainSource = fs.readFileSync(
    path.join(ROOT, "src/main/main.ts"),
    "utf8",
  );
  ok(
    mainSource.includes(
      "new VoiceV3RuntimeComposition",
    ) &&
      !mainSource.includes(
        "new VoiceV3RecoveryCoordinator",
      ),
    "production main delegates V3 startup recovery to its dedicated composition root",
  );

  const dbPath = path.join(
    os.tmpdir(),
    `foxy-v3-composition-${randomUUID()}.db`,
  );
  let flags = {
    ...DEFAULT_VOICE_FEATURE_FLAGS,
  };
  const diagnostics = new VoiceDiagnostics({
    now: () => NOW,
  });
  const rollout = new VoiceRolloutController({
    installationId: "release-composition-test",
    getFlags: () => ({ ...flags }),
    setFlags: (next) => {
      flags = { ...next };
    },
    diagnostics,
  });
  const auditEvents = [];
  const composition =
    new VoiceV3RuntimeComposition({
      diagnostics,
      rollout,
      now: () => NOW,
      openDb: (databasePath) => {
        const database = new Database(databasePath);
        runMigrations(database);
        return { db: database };
      },
      audit: (event, metadata) =>
        auditEvents.push({ event, metadata }),
    });
  try {
    const recovery = await composition.recover(
      dbPath,
    );
    eq(
      {
        sessions: recovery.sessions.scanned,
        actions: recovery.actions.scanned,
      },
      { sessions: 0, actions: 0 },
      "dedicated composition performs empty-database startup recovery",
    );
    ok(
      auditEvents.some(
        (item) =>
          item.event === "v3.recovery_complete",
      ),
      "composition publishes a content-free recovery summary",
    );
    eq(
      composition.releaseReadiness().stage,
      "blocked",
      "production composition has no implicit release evidence",
    );
    await rejects(
      () => composition.recover(dbPath),
      /run once/i,
      "startup recovery cannot be invoked twice in one composition",
    );
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${dbPath}${suffix}`, {
        force: true,
      });
    }
  }

  report("V3 release readiness and retirement guard");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
