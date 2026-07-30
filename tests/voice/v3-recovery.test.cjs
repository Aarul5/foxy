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
const {
  loadTs,
  ok,
  eq,
  report,
  ROOT,
} = require("./esbuild-load.cjs");
const { runMigrations } = loadTs(
  "src/main/agent/db/migrate.ts",
);
const {
  SqliteSessionEventStore,
} = loadTs("src/main/agent/session-v3/event-store.ts");
const {
  EffectSupervisor,
} = loadTs("src/main/agent/session-v3/effect-supervisor.ts");
const { SessionActor } = loadTs(
  "src/main/agent/session-v3/session-actor.ts",
);
const {
  SESSION_PROJECTOR_VERSION,
} = loadTs("src/main/agent/session-v3/state.ts");
const {
  replaySessionEvents,
} = loadTs("src/main/agent/session-v3/projector.ts");
const {
  VoiceV3RecoveryCoordinator,
} = loadTs(
  "src/main/agent/session-v3/recovery-coordinator.ts",
);
const { ActionRegistry } = loadTs(
  "src/main/agent/actions/registry.ts",
);
const { ActionAdjudicator } = loadTs(
  "src/main/agent/actions/adjudicator.ts",
);
const { SqliteActionJournal } = loadTs(
  "src/main/agent/actions/journal.ts",
);
const {
  PersistentActionAuthorization,
} = loadTs(
  "src/main/agent/actions/authorization.ts",
);
const { ActionOrchestrator } = loadTs(
  "src/main/agent/actions/action-orchestrator.ts",
);
const {
  hashActionValue,
  assertBoundedActionJson,
} = loadTs("src/main/agent/actions/schema.ts");
const { VoiceDiagnostics } = loadTs(
  "src/main/agent/voice/observability/voice-diagnostics.ts",
);
const { VoiceV3TraceProjector } = loadTs(
  "src/main/agent/voice/observability/v3-trace-projector.ts",
);
const { VoiceRolloutController } = loadTs(
  "src/main/agent/voice/rollout/rollout-controller.ts",
);
const {
  DEFAULT_VOICE_FEATURE_FLAGS,
} = loadTs("src/shared/voice-orchestration.ts");

const dbPath = path.join(
  os.tmpdir(),
  `foxy-v3-recovery-${randomUUID()}.db`,
);
let db;
function cleanup() {
  if (db?.open) db.close();
  db = null;
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

let now = 1_900_000_000_000;
let commandSequence = 0;
async function dispatch(actor, kind, payload, actorName = "session") {
  const snapshot = actor.getSnapshot();
  const result = await actor.dispatch({
    schemaVersion: 3,
    commandId: `setup-command-${++commandSequence}`,
    sessionId: snapshot.sessionId,
    traceId: `setup-trace-${snapshot.sessionId}`,
    policyVersion: "policy-before-crash",
    actor: actorName,
    kind,
    expectedOffset: snapshot.lastOffset,
    monotonicMs: ++now,
    occurredAt: now,
    payload,
  });
  if (!result.accepted) {
    throw new Error(`${kind} rejected: ${result.reason}`);
  }
  return result;
}

async function createOpenSession(store, sessionId) {
  const supervisor = new EffectSupervisor({
    store,
    runners: [],
    now: () => ++now,
  });
  const actor = await SessionActor.create({
    sessionId,
    policyVersion: "policy-before-crash",
    policySnapshotId: "policy-before-crash",
    store,
    effects: supervisor,
    effectMode: "disabled",
    now: () => ++now,
  });
  await dispatch(actor, "session.open", {
    privacyMode: "engaged",
    listeningMode: "continuous",
    policySnapshotId: "policy-before-crash",
  });
  await dispatch(
    actor,
    "capture.started",
    { deviceEpoch: 4, sourceSample: 0 },
    "renderer",
  );
  return { actor, supervisor };
}

const inputSchema = {
  type: "object",
  required: ["workspaceRoot"],
  properties: {
    workspaceRoot: {
      type: "string",
      minLength: 1,
      maxLength: 260,
    },
  },
  additionalProperties: false,
};
const resultSchema = {
  type: "object",
  required: ["summary"],
  properties: {
    summary: { type: "string", maxLength: 200 },
  },
  additionalProperties: false,
};
let executeCalls = 0;
function descriptor(id, risk, sideEffect) {
  return {
    id,
    version: "1",
    inputSchema,
    resultSchema,
    risk,
    sideEffect,
    requiredCapabilities: ["developer.recovery.test"],
    timeoutMs: 30_000,
    cancellation: "before_commit",
    idempotency: "supported",
    resolve: async (input) => ({
      executionInput: {
        workspaceRoot: input.workspaceRoot,
      },
      resources: [
        {
          key: hashActionValue(input.workspaceRoot),
          kind: "workspace",
          displayRef: input.workspaceRoot,
        },
      ],
      resolutionSummary: "Resolved test workspace",
    }),
    preview: () => ({
      title: "Recovery fixture",
      summary: "Exercise durable recovery without executing.",
      fields: [
        {
          label: "Workspace",
          value: "trusted-workspace",
          requiredForVoiceApproval: true,
        },
      ],
    }),
    execute: async () => {
      executeCalls += 1;
      throw new Error("startup recovery must never execute");
    },
    verify: async (receipt) => ({
      status: "verified",
      result: {
        summary: receipt.output.summary,
      },
      outcomeCategory: "receipt_verified_after_restart",
    }),
    ...(sideEffect === "reversible"
      ? {
          compensate: async () => ({
            status: "compensated",
            outcomeCategory: "recovery_fixture_compensated",
          }),
        }
      : {}),
  };
}

function policy() {
  return {
    snapshotId: "policy-actions-before-crash",
    policyVersion: "policy-actions-v1",
    principalId: "principal-recovery",
    sessionId: "session-actions",
    engaged: true,
    enabledActions: {
      "developer.recovery_read": "1",
      "developer.recovery_write": "1",
    },
    capabilities: ["developer.recovery.test"],
    trustedWorkspaceRoots: ["C:\\trusted\\project"],
    trustedApplicationIds: [],
    trustedBrowserDomains: [],
    trustedConnectorAccounts: [],
    automaticRiskClasses: ["local_read"],
    voiceApprovalRiskClasses: ["reversible_write"],
    visualApprovalRiskClasses: [],
    prohibitedActionIds: [],
    screenObservationEnabled: false,
    cloudEgressAllowed: false,
    budget: {
      maxAutomaticReads: 10,
      maxActionSteps: 20,
      maxElapsedMs: 120_000,
      maxOutputBytes: 65_536,
      maxCostUsd: 0,
    },
    expiresAt: now + 120_000,
  };
}

function candidate(id, actionId) {
  return {
    schemaVersion: 1,
    candidateId: id,
    actionId,
    version: "1",
    arguments: { workspaceRoot: "C:\\trusted\\project" },
    principalId: "principal-recovery",
    sessionId: "session-actions",
    sourceTurnId: `turn-${id}`,
    sourceRevisionId: `revision-${id}`,
    generationId: 2,
    origin: "committed_user_turn",
    intentEvidence: {
      imperative: true,
      explicitTarget: true,
      ambiguity: 0,
      directedSpeechConfidence: 0.99,
      explicitCommandConfidence: 0.99,
    },
    proposedAt: now,
  };
}

function context(item, policySnapshot) {
  return {
    principalId: item.principalId,
    sessionId: item.sessionId,
    activeTurnId: item.sourceTurnId,
    activeRevisionId: item.sourceRevisionId,
    generationId: item.generationId,
    now,
    automaticReadsUsed: 0,
    actionStepsUsed: 0,
    elapsedMs: 0,
    outputBytesUsed: 0,
    costUsdUsed: 0,
    policySnapshot,
  };
}

(async () => {
  try {
    db = new Database(dbPath);
    runMigrations(db);
    const store = new SqliteSessionEventStore(db);
    await createOpenSession(store, "session-safe-recovery");
    db.prepare(
      `UPDATE agent_sessions
       SET projector_version = 'v3.4.0'
       WHERE id = 'session-safe-recovery'`,
    ).run();
    db.prepare(
      `INSERT INTO effect_journal (
        effect_id, session_id, kind, state, input_hash,
        deadline_at, updated_at
      ) VALUES (?, ?, ?, 'requested', ?, ?, ?)`,
    ).run(
      "effect-killed-before-start",
      "session-safe-recovery",
      "provider.model.start",
      "a".repeat(64),
      now + 30_000,
      now,
    );

    await createOpenSession(store, "session-corrupt-recovery");
    db.prepare(
      `UPDATE session_events
       SET payload_json = '{"tampered":true}'
       WHERE session_id = 'session-corrupt-recovery'
         AND session_offset = 1`,
    ).run();

    const registry = new ActionRegistry();
    registry.register(
      descriptor(
        "developer.recovery_read",
        "local_read",
        "none",
      ),
    );
    registry.register(
      descriptor(
        "developer.recovery_write",
        "reversible_write",
        "reversible",
      ),
    );
    const journal = new SqliteActionJournal(db);
    let approvalSequence = 0;
    const authorization = new PersistentActionAuthorization(
      db,
      journal,
      {
        now: () => ++now,
        idFactory: () => `setup-approval-${++approvalSequence}`,
      },
    );
    const orchestrator = new ActionOrchestrator(
      new ActionAdjudicator(registry),
      journal,
      authorization,
      { now: () => ++now },
    );
    const actionPolicy = policy();
    async function plan(id, actionId = "developer.recovery_read") {
      const item = candidate(id, actionId);
      const planned = await orchestrator.plan(
        item,
        context(item, actionPolicy),
      );
      return planned;
    }

    const queued = await plan("queued");
    const inflight = await plan("inflight");
    journal.transition({
      transactionId: inflight.transaction.transactionId,
      expectedState: "QUEUED",
      nextState: "EXECUTING",
      kind: "action.execution_started",
      occurredAt: ++now,
      payload: { attempt: 1 },
      patch: { attemptCount: 1 },
    });

    const verifying = await plan("verifying");
    let verifyingTransaction = journal.transition({
      transactionId: verifying.transaction.transactionId,
      expectedState: "QUEUED",
      nextState: "EXECUTING",
      kind: "action.execution_started",
      occurredAt: ++now,
      payload: { attempt: 1 },
      patch: { attemptCount: 1 },
    });
    verifyingTransaction = journal.transition({
      transactionId: verifyingTransaction.transactionId,
      expectedState: "EXECUTING",
      nextState: "COMMIT_OBSERVED",
      kind: "action.commit_observed",
      occurredAt: ++now,
      payload: { evidenceRef: "receipt-before-crash" },
      patch: { commitObservedAt: now },
    });
    const receipt = {
      receiptId: "receipt-before-crash",
      idempotencyKey: verifyingTransaction.idempotencyKey,
      commitObserved: true,
      committedAt: now,
      evidenceRef: "receipt-before-crash",
      output: { summary: "durable receipt result" },
    };
    journal.transition({
      transactionId: verifyingTransaction.transactionId,
      expectedState: "COMMIT_OBSERVED",
      nextState: "VERIFYING",
      kind: "action.verification_started",
      occurredAt: ++now,
      payload: { receiptHash: hashActionValue(receipt) },
      patch: {
        receiptJson: assertBoundedActionJson(
          receipt,
          "recovery fixture receipt",
        ),
        receiptHash: hashActionValue(receipt),
      },
    });

    const approval = await plan(
      "approval",
      "developer.recovery_write",
    );
    eq(approval.kind, "approval_required", "write fixture is waiting for bound approval");

    const diagnostics = new VoiceDiagnostics({
      now: () => now,
    });
    const trace = new VoiceV3TraceProjector(diagnostics);
    const issues = [];
    const coordinator = new VoiceV3RecoveryCoordinator({
      db,
      registry,
      now: () => ++now,
      onSessionEvent: trace.observeSessionEvent,
      onActionState: trace.observeActionState,
      onIssue: (issue) => issues.push(issue),
    });
    const recovery = await coordinator.recover();
    trace.observeRecovery(recovery);

    eq(recovery.sessions.scanned, 2, "startup scans every nonterminal session");
    eq(recovery.sessions.safelyClosed, 1, "valid orphan session is safely closed");
    eq(recovery.sessions.effectsSettled, 1, "requested provider effect is settled");
    eq(recovery.sessions.failed, 1, "corrupt event log fails closed");
    eq(
      db.prepare(
        `SELECT lifecycle, projector_version
         FROM agent_sessions
         WHERE id = 'session-safe-recovery'`,
      ).get(),
      {
        lifecycle: "closed",
        projector_version: SESSION_PROJECTOR_VERSION,
      },
      "compatible projector is upgraded and orphan session ends closed",
    );
    eq(
      db.prepare(
        `SELECT state, outcome_category
         FROM effect_journal
         WHERE effect_id = 'effect-killed-before-start'`,
      ).get(),
      {
        state: "canceled",
        outcome_category: "recovered_before_start",
      },
      "never-started effect is durably canceled without invocation",
    );
    const recoveryKinds = db
      .prepare(
        `SELECT kind FROM session_events
         WHERE session_id = 'session-safe-recovery'
         ORDER BY session_offset DESC LIMIT 3`,
      )
      .all()
      .map((row) => row.kind)
      .reverse();
    eq(
      recoveryKinds,
      [
        "session.recovered",
        "session.close_requested",
        "session.closed",
      ],
      "safe mute and closure are canonical replayable events",
    );
    const safeEvents = [];
    for await (const event of store.read(
      "session-safe-recovery",
    )) {
      safeEvents.push(event);
    }
    const replayed = replaySessionEvents(
      "session-safe-recovery",
      safeEvents,
    );
    eq(
      {
        lifecycle: replayed.lifecycle,
        privacyMode: replayed.privacyMode,
        capture: replayed.capture,
        playback: replayed.playback.status,
        generation: replayed.generation.status,
      },
      {
        lifecycle: "closed",
        privacyMode: "muted",
        capture: "stopped",
        playback: "stopped",
        generation: "idle",
      },
      "full replay reconstructs the same fail-closed recovered authority",
    );

    eq(recovery.actions.scanned, 4, "startup scans every nonterminal action");
    eq(recovery.actions.approvalsInvalidated, 1, "restart invalidates bound approval");
    eq(recovery.actions.preExecutionExpired, 1, "queued action expires without execution");
    eq(recovery.actions.inflightMarkedUnknown, 1, "in-flight action becomes explicit unknown");
    eq(recovery.actions.receiptsVerified, 1, "durable receipt resumes verification only");
    eq(recovery.actions.manualReview, 1, "unknown action remains visible for reconciliation");
    eq(executeCalls, 0, "startup recovery never invokes any action executor");
    eq(
      journal.require(queued.transaction.transactionId).state,
      "EXPIRED",
      "queued read is not resumed under a stale policy",
    );
    eq(
      journal.require(inflight.transaction.transactionId).state,
      "UNKNOWN",
      "possibly executed action is not duplicated",
    );
    eq(
      journal.require(verifying.transaction.transactionId).state,
      "VERIFIED",
      "verification completes from durable evidence",
    );
    eq(
      authorization.byTransaction(
        approval.transaction.transactionId,
      ).state,
      "invalidated",
      "pre-crash approval cannot be replayed",
    );
    eq(
      db.prepare(
        `SELECT COUNT(*) AS n FROM action_outbox
         WHERE state != 'done'`,
      ).get().n,
      0,
      "all recoverable outbox deliveries are acknowledged",
    );

    const snapshot = diagnostics.snapshot();
    ok(snapshot.v3.sessionEvents >= 3, "committed recovery events feed V3 diagnostics");
    ok(snapshot.v3.actionTransitions >= 4, "recovered action states feed V3 diagnostics");
    eq(snapshot.v3.recovery.sessionsSafelyClosed, 1, "recovery summary is projected");
    eq(snapshot.v3.recovery.issueCount, 1, "content-free issue count is visible");
    const serialized = JSON.stringify(snapshot);
    ok(
      !serialized.includes("C:\\trusted") &&
        !serialized.includes("durable receipt result") &&
        !serialized.includes("tampered"),
      "V3 diagnostics retain no paths, action results, or event content",
    );

    let flags = Object.fromEntries(
      Object.keys(DEFAULT_VOICE_FEATURE_FLAGS).map(
        (key) => [key, true],
      ),
    );
    const rollout = new VoiceRolloutController({
      installationId: "recovery-test",
      getFlags: () => ({ ...flags }),
      setFlags: (next) => { flags = { ...next }; },
    });
    const rollback = rollout.record(
      "v3-recovery",
      "event log integrity issue",
    );
    ok(
      rollback.disabledFlags.includes("v3ContinuousMedia") &&
        rollback.disabledFlags.includes("v3ReadActions") &&
        rollback.disabledFlags.includes("v3WriteActions"),
      "recovery integrity issue disables live V3 media and autonomy",
    );
    ok(
      flags.audioWorkletCapture &&
        flags.eventOrchestration &&
        !flags.v3ContinuousMedia,
      "recovery rollback preserves the manual compatibility path",
    );

    const main = fs.readFileSync(
      path.join(ROOT, "src/main/main.ts"),
      "utf8",
    );
    ok(
      main.includes("new VoiceV3RuntimeComposition") &&
        main.includes("await voiceV3Runtime.recover("),
      "production startup delegates recovery to the V3-only composition before live runtimes",
    );
    ok(
      main.includes('voiceRollout.killSwitch(') &&
        main.includes('[\"v3ContinuousMedia\"]'),
      "operator kill switch disables the live V3 dependency root",
    );
    ok(
      main.includes("settings dependency guard"),
      "settings changes are reconciled against rollout dependencies",
    );
    const renderer = fs.readFileSync(
      path.join(ROOT, "src/notch-renderer/notch.tsx"),
      "utf8",
    );
    ok(
      main.includes("explicit-voice-enable-gesture") &&
        renderer.includes('voiceV3SetPrivacy("engaged")'),
      "continuous listening starts only from a fresh enable or hotkey gesture",
    );
    ok(
      main.includes('typeof enabled !== "boolean"'),
      "the explicit voice-enable trust boundary rejects non-boolean engagement payloads",
    );
    eq(issues.length, 1, "recovery issue callback is bounded and explicit");

    cleanup();
    report("v3 crash recovery and trace projection");
  } finally {
    cleanup();
  }
})().catch((error) => {
  cleanup();
  console.error(error);
  process.exit(1);
});
