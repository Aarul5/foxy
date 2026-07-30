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

const Database = require("better-sqlite3");
const { buildSync } = require("esbuild");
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
const {
  ActionResourceLockManager,
} = loadTs("src/main/agent/actions/locks.ts");
const { ActionOrchestrator } = loadTs(
  "src/main/agent/actions/action-orchestrator.ts",
);
const { ActionWorker } = loadTs(
  "src/main/agent/actions/action-worker.ts",
);
const { ActionCompensator } = loadTs(
  "src/main/agent/actions/action-compensator.ts",
);
const { NodeExecutorHostClient } = loadTs(
  "src/main/agent/actions/executor-host-client.ts",
);
const {
  WRITE_TEXT_FILE_ACTION_ID,
  WRITE_TEXT_FILE_MAX_BYTES,
  createWriteTextFileAction,
} = {
  ...loadTs(
    "src/main/agent/actions/executors/developer/write-text-file.ts",
  ),
  ...loadTs(
    "src/main/agent/actions/executor-host-contracts.ts",
  ),
};
const { hashActionValue } = loadTs(
  "src/main/agent/actions/schema.ts",
);
const {
  VoiceV3RecoveryCoordinator,
} = loadTs(
  "src/main/agent/session-v3/recovery-coordinator.ts",
);

const tempRoot = path.join(
  os.tmpdir(),
  `foxy-v3-write-${randomUUID()}`,
);
const workspace = path.join(tempRoot, "workspace");
const backupRoot = path.join(tempRoot, "private-backups");
const hostModulePath = path.join(
  tempRoot,
  "executor-host-entry.js",
);
const proposedAt = Date.now();
let db;

function cleanup() {
  if (db?.open) db.close();
  db = null;
  if (
    path.resolve(tempRoot).startsWith(
      path.resolve(os.tmpdir()),
    )
  ) {
    fs.rmSync(tempRoot, {
      recursive: true,
      force: true,
    });
  }
}

function sha256(value) {
  return createHash("sha256")
    .update(value)
    .digest("hex");
}

function policy() {
  return {
    snapshotId: "policy-file-write-1",
    policyVersion: "policy-file-write-v1",
    principalId: "principal-write",
    sessionId: "session-write",
    engaged: true,
    enabledActions: {
      [WRITE_TEXT_FILE_ACTION_ID]: "1",
    },
    capabilities: ["developer.file.write"],
    trustedWorkspaceRoots: [workspace],
    trustedApplicationIds: [],
    trustedBrowserDomains: [],
    trustedConnectorAccounts: [],
    automaticRiskClasses: [],
    voiceApprovalRiskClasses: [
      "reversible_write",
    ],
    visualApprovalRiskClasses: [],
    prohibitedActionIds: [],
    screenObservationEnabled: false,
    cloudEgressAllowed: false,
    budget: {
      maxAutomaticReads: 0,
      maxActionSteps: 20,
      maxElapsedMs: 60_000,
      maxOutputBytes: 64 * 1024,
      maxCostUsd: 0,
    },
    expiresAt: Date.now() + 120_000,
  };
}

function candidate(
  id,
  relativePath,
  content,
  expectedSha256,
  extra = {},
) {
  return {
    schemaVersion: 1,
    candidateId: id,
    actionId: WRITE_TEXT_FILE_ACTION_ID,
    version: "1",
    arguments: {
      workspaceRoot: workspace,
      relativePath,
      content,
      expectedSha256,
      ...extra,
    },
    principalId: "principal-write",
    sessionId: "session-write",
    sourceTurnId: `turn-${id}`,
    sourceRevisionId: `revision-${id}`,
    generationId: 7,
    origin: "committed_user_turn",
    intentEvidence: {
      imperative: true,
      explicitTarget: true,
      ambiguity: 0,
      directedSpeechConfidence: 0.99,
      explicitCommandConfidence: 0.99,
    },
    proposedAt,
  };
}

function context(item, snapshot = policy()) {
  return {
    principalId: item.principalId,
    sessionId: item.sessionId,
    activeTurnId: item.sourceTurnId,
    activeRevisionId: item.sourceRevisionId,
    generationId: item.generationId,
    now: Date.now(),
    automaticReadsUsed: 0,
    actionStepsUsed: 0,
    elapsedMs: 0,
    outputBytesUsed: 0,
    costUsdUsed: 0,
    policySnapshot: snapshot,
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

function executionOutbox(transaction, suffix) {
  return {
    outboxId: `execute-${suffix}`,
    kind: "execute",
    payloadHash: hashActionValue({
      transactionId: transaction.transactionId,
      actionId: transaction.actionId,
      actionVersion: transaction.actionVersion,
      resolvedHash: transaction.resolvedHash,
      idempotencyKey: transaction.idempotencyKey,
    }),
    availableAt: Date.now(),
  };
}

async function approveAndQueue(
  environment,
  planned,
  suffix,
) {
  environment.authorization.approve(
    planned.approvalToken,
    approvalContext(planned.transaction),
    {
      previewHeard: true,
      requiredFieldsHeard: true,
    },
  );
  return environment.authorization.consumeAndQueue(
    planned.approvalToken,
    approvalContext(planned.transaction),
    executionOutbox(planned.transaction, suffix),
  );
}

async function plan(
  environment,
  id,
  relativePath,
  content,
  expectedSha256,
  extra = {},
) {
  const item = candidate(
    id,
    relativePath,
    content,
    expectedSha256,
    extra,
  );
  return environment.orchestrator.plan(
    item,
    context(item),
  );
}

function createEnvironment() {
  const executor = new NodeExecutorHostClient({
    hostModulePath,
    backupRoot,
  });
  const descriptor = createWriteTextFileAction({
    executor,
  });
  const registry = new ActionRegistry();
  registry.register(descriptor);
  const journal = new SqliteActionJournal(db);
  let sequence = 0;
  const authorization =
    new PersistentActionAuthorization(
      db,
      journal,
      {
        now: Date.now,
        idFactory: () => `approval-${++sequence}`,
      },
    );
  const locks = new ActionResourceLockManager(
    db,
    journal,
    {
      now: Date.now,
      idFactory: () => `lease-${++sequence}`,
    },
  );
  return {
    executor,
    descriptor,
    registry,
    journal,
    authorization,
    locks,
    orchestrator: new ActionOrchestrator(
      new ActionAdjudicator(registry),
      journal,
      authorization,
      { now: Date.now },
    ),
    worker: new ActionWorker(
      registry,
      journal,
      locks,
      {
        ownerId: "write-worker",
        now: Date.now,
      },
    ),
    compensator: new ActionCompensator(
      registry,
      journal,
      locks,
      {
        ownerId: "undo-worker",
        now: Date.now,
      },
    ),
  };
}

(async () => {
  try {
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(path.join(workspace, "src"));
    buildSync({
      entryPoints: [
        path.join(
          ROOT,
          "src/main/agent/actions/executor-host-entry.ts",
        ),
      ],
      bundle: true,
      format: "cjs",
      platform: "node",
      outfile: hostModulePath,
    });
    db = new Database(":memory:");
    runMigrations(db);
    const environment = createEnvironment();

    eq(
      environment.registry
        .manifest(policy())
        .map((entry) => entry.id),
      [WRITE_TEXT_FILE_ACTION_ID],
      "write manifest exposes only the explicitly enabled exact descriptor",
    );
    ok(
      !Object.prototype.hasOwnProperty.call(
        environment.descriptor.inputSchema.properties,
        "command",
      ),
      "descriptor has no arbitrary command or process surface",
    );
    eq(
      environment.descriptor.risk,
      "reversible_write",
      "file write is never classified as an automatic read",
    );
    ok(
      typeof environment.descriptor.compensate ===
        "function",
      "reversible descriptor owns a compensation contract",
    );

    const target = path.join(
      workspace,
      "src",
      "notes.txt",
    );
    const oldContent = "old value\n";
    const newContent = "new value\n";
    fs.writeFileSync(target, oldContent);
    const writePlan = await plan(
      environment,
      "replace",
      "src/notes.txt",
      newContent,
      sha256(oldContent),
    );
    eq(
      writePlan.kind,
      "approval_required",
      "reversible write cannot execute before bound approval",
    );
    ok(
      writePlan.preview.fields.every(
        (field) => field.requiredForVoiceApproval,
      ),
      "voice approval requires hearing workspace, file, change, and precondition",
    );
    ok(
      !JSON.stringify(writePlan.preview).includes(
        newContent.trim(),
      ),
      "approval preview does not disclose or speak file content",
    );
    await approveAndQueue(
      environment,
      writePlan,
      "replace",
    );
    const verified = await environment.worker.runOnce();
    eq(
      verified.state,
      "VERIFIED",
      "isolated host write is verifier-owned before success",
    );
    eq(
      fs.readFileSync(target, "utf8"),
      newContent,
      "exact target receives the requested UTF-8 content",
    );
    eq(
      environment.journal
        .events(verified.transactionId)
        .map((event) => event.state),
      [
        "PROPOSED",
        "VALIDATED",
        "RESOLVED",
        "AUTHORIZED",
        "APPROVAL_REQUIRED",
        "APPROVED",
        "QUEUED",
        "EXECUTING",
        "COMMIT_OBSERVED",
        "VERIFYING",
        "VERIFIED",
      ],
      "write follows the durable approval/commit/verify graph",
    );
    const result = JSON.parse(verified.resultJson);
    eq(
      {
        relativePath: result.relativePath,
        previousSha256: result.previousSha256,
        currentSha256: result.currentSha256,
        byteLength: result.byteLength,
      },
      {
        relativePath: "src/notes.txt",
        previousSha256: sha256(oldContent),
        currentSha256: sha256(newContent),
        byteLength: Buffer.byteLength(newContent),
      },
      "verified result contains bounded hashes and no file body",
    );

    const duplicate = await plan(
      environment,
      "replace",
      "src/notes.txt",
      newContent,
      sha256(oldContent),
    );
    eq(
      duplicate.transaction.transactionId,
      verified.transactionId,
      "duplicate committed command reuses the same transaction",
    );
    eq(
      await environment.worker.runOnce(),
      null,
      "duplicate command creates no second execution delivery",
    );

    const compensating =
      environment.compensator.request(
        verified.transactionId,
      );
    eq(
      compensating.state,
      "COMPENSATING",
      "explicit undo is durably requested",
    );
    const compensated =
      await environment.compensator.runOnce();
    eq(
      compensated.state,
      "COMPENSATED",
      "private backup restore reaches a verified compensation terminal",
    );
    eq(
      fs.readFileSync(target, "utf8"),
      oldContent,
      "compensation restores the exact preimage",
    );
    eq(
      environment.compensator.request(
        verified.transactionId,
      ).state,
      "COMPENSATED",
      "duplicate undo request is idempotent",
    );

    const createPath = path.join(
      workspace,
      "src",
      "created.txt",
    );
    const createPlan = await plan(
      environment,
      "create",
      "src/created.txt",
      "created\n",
      "absent",
    );
    await approveAndQueue(
      environment,
      createPlan,
      "create",
    );
    const created = await environment.worker.runOnce();
    eq(
      created.state,
      "VERIFIED",
      "explicit absent precondition supports bounded creation",
    );
    ok(
      fs.existsSync(createPath),
      "new file exists only after verified execution",
    );
    environment.compensator.request(
      created.transactionId,
    );
    eq(
      (
        await environment.compensator.runOnce()
      ).state,
      "COMPENSATED",
      "new-file compensation is verified",
    );
    ok(
      !fs.existsSync(createPath),
      "compensation of a create removes only that exact file",
    );

    const stalePlan = await plan(
      environment,
      "stale",
      "src/notes.txt",
      "must not write\n",
      "a".repeat(64),
    );
    eq(
      stalePlan.kind,
      "denied",
      "stale preimage is rejected before approval or execution",
    );
    eq(
      fs.readFileSync(target, "utf8"),
      oldContent,
      "stale preimage denial leaves the file unchanged",
    );

    for (const [id, relativePath] of [
      ["parent", "../escape.txt"],
      ["git", ".git/config"],
      ["backslash", "src\\escape.txt"],
    ]) {
      const denied = await plan(
        environment,
        id,
        relativePath,
        "blocked",
        "absent",
      );
      eq(
        denied.kind,
        "denied",
        `${id} path is rejected at descriptor resolution`,
      );
    }
    const command = await plan(
      environment,
      "command",
      "src/command.txt",
      "safe",
      "absent",
      { command: "powershell -Command Remove-Item" },
    );
    eq(
      command.kind,
      "denied",
      "unknown command-like field fails exact schema validation",
    );
    const oversized = await plan(
      environment,
      "oversized",
      "src/large.txt",
      "é".repeat(WRITE_TEXT_FILE_MAX_BYTES),
      "absent",
    );
    eq(
      oversized.kind,
      "denied",
      "UTF-8 byte bound rejects multibyte content that passes character count",
    );

    const divergencePath = path.join(
      workspace,
      "src",
      "divergence.txt",
    );
    fs.writeFileSync(divergencePath, "before\n");
    const divergencePlan = await plan(
      environment,
      "divergence",
      "src/divergence.txt",
      "foxy write\n",
      sha256("before\n"),
    );
    await approveAndQueue(
      environment,
      divergencePlan,
      "divergence",
    );
    const divergenceWrite =
      await environment.worker.runOnce();
    fs.writeFileSync(
      divergencePath,
      "newer user edit\n",
    );
    environment.compensator.request(
      divergenceWrite.transactionId,
    );
    const divergenceUndo =
      await environment.compensator.runOnce();
    eq(
      divergenceUndo.state,
      "UNKNOWN",
      "undo refuses to overwrite a target changed after Foxy's commit",
    );
    eq(
      fs.readFileSync(divergencePath, "utf8"),
      "newer user edit\n",
      "divergence guard preserves the newer external edit",
    );

    const crashPath = path.join(
      workspace,
      "src",
      "crash.txt",
    );
    fs.writeFileSync(crashPath, "before crash\n");
    const crashPlan = await plan(
      environment,
      "undo-crash",
      "src/crash.txt",
      "written before crash\n",
      sha256("before crash\n"),
    );
    await approveAndQueue(
      environment,
      crashPlan,
      "undo-crash",
    );
    const crashWrite = await environment.worker.runOnce();
    environment.compensator.request(
      crashWrite.transactionId,
    );
    const recovery =
      await new VoiceV3RecoveryCoordinator({
        db,
        registry: environment.registry,
      }).recover();
    eq(
      recovery.actions.manualReview >= 2,
      true,
      "restart leaves in-flight compensation and divergent outcomes for manual reconciliation",
    );
    eq(
      environment.journal.require(
        crashWrite.transactionId,
      ).state,
      "COMPENSATING",
      "startup never blindly repeats a possibly committed compensation",
    );
    eq(
      fs.readFileSync(crashPath, "utf8"),
      "written before crash\n",
      "recovery coordinator performs no filesystem compensation",
    );

    const allOutboxes = db
      .prepare(
        `SELECT kind, state, COUNT(*) AS count
         FROM action_outbox
         GROUP BY kind, state
         ORDER BY kind, state`,
      )
      .all();
    ok(
      allOutboxes.some(
        (row) =>
          row.kind === "execute" &&
          row.state === "done",
      ) &&
        allOutboxes.some(
          (row) =>
            row.kind === "compensate" &&
            row.state === "pending",
        ),
      "execute and compensation deliveries remain independently durable",
    );

    cleanup();
    report(
      "V3 isolated reversible text-file action",
    );
  } finally {
    cleanup();
  }
})().catch((error) => {
  cleanup();
  console.error(error);
  process.exit(1);
});
