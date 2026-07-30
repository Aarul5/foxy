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
const { MIGRATIONS } = loadTs("src/main/agent/db/migrations.ts");
const { ActionRegistry } = loadTs("src/main/agent/actions/registry.ts");
const { ActionAdjudicator } = loadTs("src/main/agent/actions/adjudicator.ts");
const {
  SqliteActionJournal,
} = loadTs("src/main/agent/actions/journal.ts");
const {
  PersistentActionAuthorization,
} = loadTs("src/main/agent/actions/authorization.ts");
const {
  ActionResourceLockManager,
} = loadTs("src/main/agent/actions/locks.ts");
const {
  ActionOrchestrator,
} = loadTs("src/main/agent/actions/action-orchestrator.ts");
const {
  hashActionValue,
} = loadTs("src/main/agent/actions/schema.ts");

const dbPath = path.join(
  os.tmpdir(),
  `foxy-v3-action-journal-${randomUUID()}.db`,
);
let db;
function cleanup() {
  if (db && db.open) db.close();
  db = null;
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}
async function rejects(factory, pattern, message) {
  try {
    await factory();
    ok(false, message);
  } catch (error) {
    ok(pattern.test(String(error && error.message)), message);
  }
}

let executeCalls = 0;
const inputSchema = {
  type: "object",
  required: ["workspace"],
  properties: {
    workspace: { type: "string", minLength: 1, maxLength: 260 },
  },
  additionalProperties: false,
};
const resultSchema = {
  type: "object",
  required: ["summary"],
  properties: {
    summary: { type: "string", maxLength: 1_000 },
  },
  additionalProperties: false,
};
function descriptor(id, risk, sideEffect, idempotency) {
  return {
    id,
    version: "1",
    inputSchema,
    resultSchema,
    risk,
    sideEffect,
    requiredCapabilities: ["developer.workspace.read"],
    timeoutMs: 5_000,
    cancellation: "before_commit",
    idempotency,
    resolve: async (arguments_) => ({
      executionInput: { workspace: arguments_.workspace },
      resources: [
        {
          key: hashActionValue(arguments_.workspace),
          kind: "workspace",
          displayRef: arguments_.workspace,
        },
      ],
      resolutionSummary: "Resolved a policy-trusted workspace.",
    }),
    preview: () => ({
      title: risk === "local_read" ? "Inspect workspace" : "Change workspace",
      summary: risk === "local_read"
        ? "Read bounded workspace metadata."
        : "Apply one reversible workspace change.",
      fields: [
        {
          label: "Workspace",
          value: "C:\\trusted\\project",
          requiredForVoiceApproval: true,
        },
        {
          label: "Operation",
          value: risk === "local_read" ? "Read metadata" : "Reversible change",
          requiredForVoiceApproval: true,
        },
      ],
    }),
    execute: async () => {
      executeCalls++;
      throw new Error("W10 must not execute actions");
    },
    verify: async () => ({
      status: "verified",
      result: { summary: "verified" },
      outcomeCategory: "test",
    }),
    ...(sideEffect === "reversible"
      ? {
          compensate: async () => ({
            status: "compensated",
            outcomeCategory: "test_compensated",
          }),
        }
      : {}),
  };
}

let now = 1_700_000_000_000;
let secureSequence = 0;
const idFactory = () => `secure-${++secureSequence}`;
function policy({
  snapshotId = "policy-actions-1",
  voice = ["reversible_write"],
  visual = [],
} = {}) {
  return {
    snapshotId,
    policyVersion: "policy-v1",
    principalId: "principal-1",
    sessionId: "session-1",
    engaged: true,
    enabledActions: {
      "developer.read_test": "1",
      "developer.write_test": "1",
    },
    capabilities: ["developer.workspace.read"],
    trustedWorkspaceRoots: ["C:\\trusted\\project"],
    trustedApplicationIds: [],
    trustedBrowserDomains: [],
    trustedConnectorAccounts: [],
    automaticRiskClasses: ["local_read"],
    voiceApprovalRiskClasses: voice,
    visualApprovalRiskClasses: visual,
    prohibitedActionIds: [],
    screenObservationEnabled: false,
    cloudEgressAllowed: false,
    budget: {
      maxAutomaticReads: 5,
      maxActionSteps: 10,
      maxElapsedMs: 30_000,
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
    arguments: { workspace: "C:\\trusted\\project" },
    principalId: "principal-1",
    sessionId: "session-1",
    sourceTurnId: `turn-${id}`,
    sourceRevisionId: `revision-${id}`,
    generationId: 7,
    origin: "committed_user_turn",
    intentEvidence: {
      imperative: true,
      explicitTarget: true,
      ambiguity: 0,
      directedSpeechConfidence: 0.95,
      explicitCommandConfidence: 0.99,
    },
    proposedAt: now,
  };
}
function context(candidate_, policy_) {
  return {
    principalId: candidate_.principalId,
    sessionId: candidate_.sessionId,
    activeTurnId: candidate_.sourceTurnId,
    activeRevisionId: candidate_.sourceRevisionId,
    generationId: candidate_.generationId,
    now,
    automaticReadsUsed: 0,
    actionStepsUsed: 0,
    elapsedMs: 0,
    outputBytesUsed: 0,
    costUsdUsed: 0,
    policySnapshot: policy_,
  };
}
function approvalContext(transaction) {
  return {
    principalId: transaction.principalId,
    sessionId: transaction.sessionId,
    sourceTurnId: transaction.sourceTurnId,
    generationId: transaction.generationId,
    policySnapshotId: transaction.policySnapshotId,
  };
}

(async () => {
  try {
    const upgradeDb = new Database(":memory:");
    upgradeDb.exec(
      `CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      )`,
    );
    for (const migration of MIGRATIONS.filter(
      (item) => item.version <= 4,
    )) {
      upgradeDb.exec(migration.up);
      upgradeDb
        .prepare(
          `INSERT INTO schema_migrations
           (version, name, applied_at) VALUES (?, ?, ?)`,
        )
        .run(migration.version, migration.name, now);
    }
    eq(
      runMigrations(upgradeDb),
      { from: 4, to: 5, applied: [5] },
      "existing V3 database upgrades additively from migration 4",
    );
    upgradeDb.close();

    db = new Database(dbPath);
    eq(
      runMigrations(db),
      { from: 0, to: 5, applied: [1, 2, 3, 4, 5] },
      "fresh database applies durable action migration",
    );
    const actionTables = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name LIKE 'action_%'
         ORDER BY name`,
      )
      .all()
      .map((row) => row.name);
    eq(
      actionTables,
      [
        "action_approvals",
        "action_journal_events",
        "action_outbox",
        "action_resource_leases",
        "action_transactions",
      ],
      "migration creates journal, approval, lock, and outbox tables",
    );
    eq(
      runMigrations(db),
      { from: 5, to: 5, applied: [] },
      "action migration is idempotent",
    );

    const registry = new ActionRegistry();
    registry.register(
      descriptor("developer.read_test", "local_read", "none", "supported"),
    );
    registry.register(
      descriptor(
        "developer.write_test",
        "reversible_write",
        "reversible",
        "required",
      ),
    );
    const adjudicator = new ActionAdjudicator(registry);
    let journal = new SqliteActionJournal(db);
    let authorization = new PersistentActionAuthorization(
      db,
      journal,
      { now: () => now, idFactory, ttlMs: 20_000 },
    );
    const orchestrator = new ActionOrchestrator(
      adjudicator,
      journal,
      authorization,
      { now: () => now },
    );

    const readCandidate = candidate(
      "read-1",
      "developer.read_test",
    );
    const readPolicy = policy();
    let planned = await orchestrator.plan(
      readCandidate,
      context(readCandidate, readPolicy),
    );
    eq(planned.kind, "queued", "authorized local read stops at durable queue");
    const readTransaction = planned.transaction;
    eq(readTransaction.state, "QUEUED", "local read is queued but not executed");
    eq(executeCalls, 0, "W10 planner never invokes descriptor execute");
    eq(
      journal.events(readTransaction.transactionId).map((event) => event.state),
      ["PROPOSED", "VALIDATED", "RESOLVED", "AUTHORIZED", "QUEUED"],
      "action planning is append-only and fully ordered",
    );
    const readOutboxId = `outbox-${readTransaction.candidateHash.slice(0, 32)}`;
    eq(journal.getOutbox(readOutboxId).state, "pending", "queue transition atomically creates outbox");
    eq(
      journal.listRecoverable().map((item) => item.transactionId),
      [readTransaction.transactionId],
      "queued action is recoverable after process loss",
    );

    planned = await orchestrator.plan(
      readCandidate,
      context(readCandidate, readPolicy),
    );
    eq(planned.transaction.transactionId, readTransaction.transactionId, "duplicate proposal resolves to same transaction");
    eq(journal.events(readTransaction.transactionId).length, 5, "duplicate proposal appends no transitions");
    const readClaim = journal.claimReadyOutbox(
      "read-worker",
      now,
      2_000,
    );
    eq(readClaim.outboxId, readOutboxId, "read outbox can be leased without implicit execution");
    journal.completeOutbox(readClaim.outboxId, "read-worker", now);

    await rejects(
      async () =>
        journal.create({
          transactionId: "conflicting-transaction",
          sessionId: readTransaction.sessionId,
          principalId: readTransaction.principalId,
          sourceTurnId: readTransaction.sourceTurnId,
          sourceRevisionId: readTransaction.sourceRevisionId,
          generationId: readTransaction.generationId,
          policySnapshotId: readTransaction.policySnapshotId,
          actionId: readTransaction.actionId,
          actionVersion: readTransaction.actionVersion,
          riskClass: readTransaction.riskClass,
          sideEffect: readTransaction.sideEffect,
          candidateHash: "f".repeat(64),
          idempotencyKey: readTransaction.idempotencyKey,
          createdAt: now,
          deadlineAt: now + 5_000,
        }),
      /idempotency key/i,
      "idempotency key cannot bind two transactions",
    );

    const writeCandidate = candidate(
      "write-1",
      "developer.write_test",
    );
    const writePolicy = policy();
    const writePlan = await orchestrator.plan(
      writeCandidate,
      context(writeCandidate, writePolicy),
    );
    eq(writePlan.kind, "approval_required", "reversible write requires bound approval");
    const writeTransaction = writePlan.transaction;
    eq(writeTransaction.state, "APPROVAL_REQUIRED", "approval request is durable");
    eq(
      authorization.byTransaction(writeTransaction.transactionId).state,
      "pending",
      "pending approval survives outside planner memory",
    );

    let lockNow = now;
    const locks = new ActionResourceLockManager(db, journal, {
      now: () => lockNow,
      idFactory,
      leaseMs: 5_000,
    });
    const resources = [
      { key: "b", kind: "file", displayRef: "B" },
      { key: "a", kind: "workspace", displayRef: "A" },
    ];
    const readLease = locks.acquire(readTransaction.transactionId, resources);
    eq(
      readLease.resourceKeys,
      ["file:b", "workspace:a"],
      "resource leases are acquired in canonical global order",
    );
    await rejects(
      async () => locks.acquire(readTransaction.transactionId, resources),
      /already holds/i,
      "one transaction cannot rotate its active lease token by reacquiring",
    );
    await rejects(
      async () => locks.acquire(writeTransaction.transactionId, resources),
      /held by/i,
      "overlapping action cannot partially acquire held resources",
    );
    lockNow += 5_001;
    const writeLease = locks.acquire(writeTransaction.transactionId, resources);
    eq(writeLease.resourceKeys.length, 2, "expired crash lease can be safely reacquired");
    eq(locks.release(readLease), 0, "stale lease token cannot release replacement owner");
    eq(locks.release(writeLease), 2, "current owner releases all resources atomically");

    await rejects(
      async () =>
        authorization.approve(
          writePlan.approvalToken,
          approvalContext(writeTransaction),
          {
            previewHeard: true,
            requiredFieldsHeard: false,
          },
        ),
      /fully-heard/i,
      "voice approval fails unless every required preview field was heard",
    );
    eq(
      journal.require(writeTransaction.transactionId).state,
      "APPROVAL_REQUIRED",
      "failed approval leaves journal unchanged",
    );
    await rejects(
      async () =>
        authorization.approve(
          writePlan.approvalToken,
          {
            ...approvalContext(writeTransaction),
            generationId: 8,
          },
          {
            previewHeard: true,
            requiredFieldsHeard: true,
          },
        ),
      /wrong-generation/i,
      "approval is generation-bound",
    );

    // Simulate a process restart: only SQLite state and the trusted token remain.
    journal = new SqliteActionJournal(db);
    authorization = new PersistentActionAuthorization(
      db,
      journal,
      { now: () => now, idFactory, ttlMs: 20_000 },
    );
    const approved = authorization.approve(
      writePlan.approvalToken,
      approvalContext(writeTransaction),
      {
        previewHeard: true,
        requiredFieldsHeard: true,
      },
    );
    eq(approved.state, "approved", "approval resumes from durable pending state");
    eq(
      journal.require(writeTransaction.transactionId).state,
      "APPROVED",
      "approval row and transaction advance atomically",
    );
    const writeOutbox = {
      outboxId: "outbox-write-1",
      kind: "execute",
      payloadHash: hashActionValue({
        transactionId: writeTransaction.transactionId,
      }),
      availableAt: now,
    };
    const queuedWrite = authorization.consumeAndQueue(
      writePlan.approvalToken,
      approvalContext(writeTransaction),
      writeOutbox,
    );
    eq(queuedWrite.state, "QUEUED", "one-use approval atomically queues execution");
    eq(
      authorization.get(writePlan.approvalToken.approvalId).state,
      "consumed",
      "approval is durably consumed",
    );
    await rejects(
      async () =>
        authorization.consumeAndQueue(
          writePlan.approvalToken,
          approvalContext(writeTransaction),
          writeOutbox,
        ),
      /state-consumed/i,
      "consumed approval cannot be replayed",
    );

    await rejects(
      async () =>
        journal.transition({
          transactionId: writeTransaction.transactionId,
          expectedState: "QUEUED",
          nextState: "VERIFIED",
          kind: "action.verified",
          occurredAt: now,
          payload: {},
        }),
      /invalid action transition/i,
      "journal forbids model-like jump from queued to verified",
    );
    await rejects(
      async () =>
        journal.transition({
          transactionId: writeTransaction.transactionId,
          expectedState: "QUEUED",
          nextState: "EXECUTING",
          kind: "action.execution_started",
          occurredAt: now - 1,
          payload: {},
        }),
      /time cannot regress/i,
      "journal rejects timestamp regression",
    );

    let claimed = journal.claimReadyOutbox("worker-a", now, 2_000);
    eq(claimed.outboxId, "outbox-write-1", "oldest ready outbox is claimed deterministically");
    eq(claimed.attempts, 1, "first claim records one attempt");
    now += 2_001;
    claimed = journal.claimReadyOutbox("worker-b", now, 2_000);
    eq(claimed.outboxId, "outbox-write-1", "expired worker lease is reclaimable after crash");
    eq(claimed.attempts, 2, "reclaim records a second attempt without executing twice blindly");
    await rejects(
      async () => journal.completeOutbox(claimed.outboxId, "worker-a", now),
      /not active/i,
      "old worker cannot complete a reclaimed outbox",
    );
    eq(
      journal.completeOutbox(claimed.outboxId, "worker-b", now).state,
      "done",
      "current worker can acknowledge durable outbox completion",
    );
    eq(executeCalls, 0, "outbox operations still do not execute descriptors");

    const visualCandidate = candidate(
      "write-visual",
      "developer.write_test",
    );
    const visualPolicy = policy({
      snapshotId: "policy-actions-visual",
      voice: [],
      visual: ["reversible_write"],
    });
    const visualPlan = await new ActionOrchestrator(
      adjudicator,
      journal,
      authorization,
      { now: () => now },
    ).plan(
      visualCandidate,
      context(visualCandidate, visualPolicy),
    );
    eq(visualPlan.kind, "approval_required", "policy can require visual approval");
    await rejects(
      async () =>
        authorization.approve(
          visualPlan.approvalToken,
          approvalContext(visualPlan.transaction),
          {
            previewHeard: false,
            requiredFieldsHeard: false,
          },
        ),
      /visual-evidence-required/i,
      "visual approval requires trusted visual evidence",
    );
    eq(
      authorization.approve(
        visualPlan.approvalToken,
        approvalContext(visualPlan.transaction),
        {
          previewHeard: false,
          requiredFieldsHeard: false,
          visualEvidenceId: "visual-evidence-1",
        },
      ).state,
      "approved",
      "trusted visual evidence satisfies visual modality only",
    );
    ok(
      journal
        .listRecoverable()
        .some(
          (item) =>
            item.transactionId ===
              visualPlan.transaction.transactionId &&
            item.state === "APPROVED",
        ),
      "approved but unqueued work is discoverable for recovery",
    );

    const invalidatedCandidate = candidate(
      "write-invalidated",
      "developer.write_test",
    );
    const invalidatedPolicy = policy({
      snapshotId: "policy-actions-invalidated",
    });
    const invalidatedPlan = await new ActionOrchestrator(
      adjudicator,
      journal,
      authorization,
      { now: () => now },
    ).plan(
      invalidatedCandidate,
      context(invalidatedCandidate, invalidatedPolicy),
    );
    eq(
      authorization.invalidate(
        invalidatedPlan.transaction.transactionId,
        "generation_changed",
      ).state,
      "invalidated",
      "generation/policy changes can durably invalidate pending approval",
    );
    eq(
      journal.require(
        invalidatedPlan.transaction.transactionId,
      ).state,
      "REJECTED",
      "approval invalidation terminates the bound transaction",
    );
    await rejects(
      async () =>
        authorization.approve(
          invalidatedPlan.approvalToken,
          approvalContext(invalidatedPlan.transaction),
          {
            previewHeard: true,
            requiredFieldsHeard: true,
          },
        ),
      /state-invalidated/i,
      "invalidated approval token cannot be revived",
    );

    const expiringCandidate = candidate(
      "write-expire",
      "developer.write_test",
    );
    const expiringPolicy = policy({
      snapshotId: "policy-actions-expire",
    });
    const expiringPlan = await new ActionOrchestrator(
      adjudicator,
      journal,
      authorization,
      { now: () => now },
    ).plan(
      expiringCandidate,
      context(expiringCandidate, expiringPolicy),
    );
    eq(expiringPlan.kind, "approval_required", "second write reaches approval wait");
    now = expiringPlan.approvalToken.expiresAt + 1;
    ok(authorization.expirePending(now) >= 1, "expired approvals are durably swept");
    eq(
      journal.require(expiringPlan.transaction.transactionId).state,
      "EXPIRED",
      "approval expiry also terminates the action transaction",
    );

    const recoverableStates = journal
      .listRecoverable()
      .map((item) => item.state);
    ok(recoverableStates.includes("QUEUED"), "queued work remains discoverable for recovery");

    const events = journal.events(readTransaction.transactionId);
    db.prepare(
      `UPDATE action_journal_events
       SET payload_hash = ?
       WHERE transaction_id = ? AND sequence = ?`,
    ).run("0".repeat(64), readTransaction.transactionId, events.length - 1);
    await rejects(
      async () => journal.events(readTransaction.transactionId),
      /integrity mismatch/i,
      "tampered journal event is detected during replay",
    );

    report("v3-action-journal");
  } catch (error) {
    console.error(error);
    ok(false, "v3 action journal harness completed");
    report("v3-action-journal");
  } finally {
    cleanup();
  }
})();
