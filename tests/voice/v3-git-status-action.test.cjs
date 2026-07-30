const fs = require("fs");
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
const { ActionRegistry } = loadTs(
  "src/main/agent/actions/registry.ts",
);
const { ActionAdjudicator } = loadTs(
  "src/main/agent/actions/adjudicator.ts",
);
const { SqliteActionJournal } = loadTs(
  "src/main/agent/actions/journal.ts",
);
const { PersistentActionAuthorization } = loadTs(
  "src/main/agent/actions/authorization.ts",
);
const { ActionResourceLockManager } = loadTs(
  "src/main/agent/actions/locks.ts",
);
const { ActionOrchestrator } = loadTs(
  "src/main/agent/actions/action-orchestrator.ts",
);
const { ActionWorker } = loadTs(
  "src/main/agent/actions/action-worker.ts",
);
const { NodeFixedProcessRunner } = loadTs(
  "src/main/agent/actions/fixed-process-runner.ts",
);
const {
  GIT_STATUS_ACTION_ID,
  GIT_STATUS_MAX_FILES,
  GIT_STATUS_MAX_OUTPUT_BYTES,
  GIT_STATUS_MAX_RESULT_BYTES,
  createGitStatusAction,
  parseGitStatusPorcelainV2,
} = loadTs(
  "src/main/agent/actions/executors/developer/git-status.ts",
);
const {
  assertBoundedActionJson,
  hashActionValue,
} = loadTs("src/main/agent/actions/schema.ts");

const NOW = 1_800_000_000_000;
const TRUSTED_ROOT = "C:\\trusted\\project";
const ESCAPED_ROOT = "C:\\outside\\project";
const GIT_EXE = "C:\\Program Files\\Git\\cmd\\git.exe";
const databases = [];

function makeFileSystem(realpaths = {}) {
  return {
    async realpath(value) {
      if (Object.prototype.hasOwnProperty.call(realpaths, value)) {
        const resolved = realpaths[value];
        if (resolved instanceof Error) throw resolved;
        return resolved;
      }
      return value;
    },
    async stat(value) {
      if (
        value === TRUSTED_ROOT ||
        value === ESCAPED_ROOT ||
        value === "C:\\other\\project"
      ) {
        return {
          isDirectory: () => true,
          isFile: () => false,
        };
      }
      if (
        value === path.join(TRUSTED_ROOT, ".git") ||
        value === path.join(ESCAPED_ROOT, ".git") ||
        value === path.join("C:\\other\\project", ".git")
      ) {
        return {
          isDirectory: () => true,
          isFile: () => false,
        };
      }
      throw new Error(`ENOENT ${value}`);
    },
  };
}

function successfulStatusOutput() {
  const hash = "a".repeat(40);
  return [
    "# branch.oid abcdef123456",
    "# branch.head main",
    "# branch.upstream origin/main",
    "# branch.ab +2 -1",
    `1 .M N... 100644 100644 100644 ${hash} ${hash} src/a.ts`,
    `1 M. N... 100644 100644 100644 ${hash} ${hash} src/b.ts`,
    `2 R. N... 100644 100644 100644 ${hash} ${hash} R100 src/new.ts`,
    "src/old.ts",
    `u UU N... 100644 100644 100644 100644 ${hash} ${hash} ${hash} conflict.ts`,
    "? new.txt",
    "",
  ].join("\0");
}

function fakeRunner(resultFactory) {
  const requests = [];
  return {
    requests,
    async run(request) {
      requests.push(request);
      return resultFactory(request, requests.length);
    },
  };
}

function processResult(stdout = successfulStatusOutput()) {
  return {
    exitCode: 0,
    termination: "exit",
    stdout,
    stderr: "",
    outputBytes: Buffer.byteLength(stdout),
    startedAt: NOW,
    finishedAt: NOW + 2,
  };
}

function policy(root = TRUSTED_ROOT, enabled = true) {
  return {
    snapshotId: "policy-git-read-1",
    policyVersion: "policy-v1",
    principalId: "principal-1",
    sessionId: "session-1",
    engaged: true,
    enabledActions: enabled
      ? { [GIT_STATUS_ACTION_ID]: "1" }
      : {},
    capabilities: ["developer.git.read"],
    trustedWorkspaceRoots: [root],
    trustedApplicationIds: [],
    trustedBrowserDomains: [],
    trustedConnectorAccounts: [],
    automaticRiskClasses: ["local_read"],
    voiceApprovalRiskClasses: [],
    visualApprovalRiskClasses: [],
    prohibitedActionIds: [],
    screenObservationEnabled: false,
    cloudEgressAllowed: false,
    budget: {
      maxAutomaticReads: 5,
      maxActionSteps: 10,
      maxElapsedMs: 30_000,
      maxOutputBytes: GIT_STATUS_MAX_OUTPUT_BYTES,
      maxCostUsd: 0,
    },
    expiresAt: NOW + 120_000,
  };
}

function candidate(id, workspaceRoot = TRUSTED_ROOT, extra = {}) {
  return {
    schemaVersion: 1,
    candidateId: id,
    actionId: GIT_STATUS_ACTION_ID,
    version: "1",
    arguments: {
      workspaceRoot,
      includeUntracked: true,
      ...extra,
    },
    principalId: "principal-1",
    sessionId: "session-1",
    sourceTurnId: `turn-${id}`,
    sourceRevisionId: `revision-${id}`,
    generationId: 11,
    origin: "committed_user_turn",
    intentEvidence: {
      imperative: true,
      explicitTarget: true,
      ambiguity: 0,
      directedSpeechConfidence: 0.99,
      explicitCommandConfidence: 0.99,
    },
    proposedAt: NOW,
  };
}

function context(candidate_, policy_) {
  return {
    principalId: candidate_.principalId,
    sessionId: candidate_.sessionId,
    activeTurnId: candidate_.sourceTurnId,
    activeRevisionId: candidate_.sourceRevisionId,
    generationId: candidate_.generationId,
    now: NOW,
    automaticReadsUsed: 0,
    actionStepsUsed: 0,
    elapsedMs: 0,
    outputBytesUsed: 0,
    costUsdUsed: 0,
    policySnapshot: policy_,
  };
}

function setup(runner, fileSystem = makeFileSystem()) {
  const db = new Database(":memory:");
  databases.push(db);
  runMigrations(db);
  const registry = new ActionRegistry();
  const descriptor = createGitStatusAction({
    gitExecutablePath: GIT_EXE,
    runner,
    fileSystem,
  });
  registry.register(descriptor);
  const journal = new SqliteActionJournal(db);
  let sequence = 0;
  const authorization = new PersistentActionAuthorization(
    db,
    journal,
    {
      now: () => NOW,
      idFactory: () => `approval-${++sequence}`,
    },
  );
  const orchestrator = new ActionOrchestrator(
    new ActionAdjudicator(registry),
    journal,
    authorization,
    { now: () => NOW },
  );
  const locks = new ActionResourceLockManager(db, journal, {
    now: () => NOW,
    idFactory: () => `lease-${++sequence}`,
    leaseMs: 30_000,
  });
  const worker = new ActionWorker(registry, journal, locks, {
    ownerId: `worker-${++sequence}`,
    now: () => NOW,
  });
  return {
    db,
    descriptor,
    registry,
    journal,
    orchestrator,
    locks,
    worker,
  };
}

async function plan(env, id, root = TRUSTED_ROOT, extra = {}) {
  const item = candidate(id, root, extra);
  return env.orchestrator.plan(
    item,
    context(item, policy()),
  );
}

function outboxId(transaction) {
  return `outbox-${transaction.candidateHash.slice(0, 32)}`;
}

function executionOutboxHash(transaction) {
  return hashActionValue({
    transactionId: transaction.transactionId,
    actionId: transaction.actionId,
    actionVersion: transaction.actionVersion,
    resolvedHash: transaction.resolvedHash,
    idempotencyKey: transaction.idempotencyKey,
  });
}

(async () => {
  try {
    const runner = fakeRunner(() => processResult());
    const env = setup(runner);
    eq(
      env.registry.manifest(policy()).map((entry) => entry.id),
      [GIT_STATUS_ACTION_ID],
      "enabled manifest exposes only the fixed Git read",
    );
    eq(
      env.registry.manifest(policy(TRUSTED_ROOT, false)),
      [],
      "read manifest is empty when the rollout gate is disabled",
    );
    ok(
      !Object.prototype.hasOwnProperty.call(
        env.descriptor.inputSchema.properties,
        "command",
      ),
      "Git action input has no model-controlled command field",
    );

    const queued = await plan(env, "success");
    eq(queued.kind, "queued", "trusted explicit Git read is durably queued");
    const verified = await env.worker.runOnce();
    eq(verified.state, "VERIFIED", "worker executes and verifies Git status");
    eq(verified.attemptCount, 1, "one execution attempt is recorded");
    eq(verified.outcomeCategory, "git_status_verified", "verified outcome is typed");
    const result = JSON.parse(verified.resultJson);
    eq(result.branch, {
      ahead: 2,
      behind: 1,
      head: "main",
      oid: "abcdef123456",
      upstream: "origin/main",
    }, "porcelain-v2 branch metadata is parsed");
    eq(result.counts, {
      deleted: 0,
      modified: 2,
      renamed: 1,
      staged: 3,
      total: 5,
      unmerged: 1,
      untracked: 1,
    }, "bounded status counters distinguish repository states");
    eq(
      result.files.map((file) => file.path),
      [
        "src/a.ts",
        "src/b.ts",
        "src/new.ts",
        "conflict.ts",
        "new.txt",
      ],
      "renamed original path is consumed without becoming a second record",
    );
    eq(runner.requests.length, 1, "one process is launched");
    const request = runner.requests[0];
    eq(request.executablePath, GIT_EXE, "trusted composition fixes the executable");
    eq(request.cwd, TRUSTED_ROOT, "process cwd is the canonical trusted root");
    eq(
      request.arguments,
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-C",
        TRUSTED_ROOT,
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        "--untracked-files=normal",
      ],
      "Git arguments are a fixed array with only the resolved root inserted",
    );
    eq(request.environment, {
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      GIT_PAGER: "cat",
      LC_ALL: "C",
    }, "Git execution disables optional locks, prompting, and paging");
    eq(
      env.journal.getOutbox(outboxId(verified)).state,
      "done",
      "verified execution durably completes its outbox",
    );
    eq(
      env.locks.listForTransaction(verified.transactionId),
      [],
      "worker releases the persistent workspace lease",
    );
    eq(
      env.journal.events(verified.transactionId).map((event) => event.state),
      [
        "PROPOSED",
        "VALIDATED",
        "RESOLVED",
        "AUTHORIZED",
        "QUEUED",
        "EXECUTING",
        "COMMIT_OBSERVED",
        "VERIFYING",
        "VERIFIED",
      ],
      "read action follows the exact durable execute/commit/verify graph",
    );

    const duplicate = await plan(env, "success");
    eq(duplicate.transaction.transactionId, verified.transactionId, "duplicate proposal reuses the transaction");
    eq(await env.worker.runOnce(), null, "completed duplicate has no second outbox delivery");
    eq(runner.requests.length, 1, "duplicate proposal never launches Git twice");

    const commandCandidate = candidate(
      "command-field",
      TRUSTED_ROOT,
      { command: "git clean -fdx" },
    );
    const commandDenied = await env.orchestrator.plan(
      commandCandidate,
      context(commandCandidate, policy()),
    );
    eq(commandDenied.kind, "denied", "arbitrary command input is rejected");
    eq(commandDenied.reason, "schema_invalid", "exact schema enforces the command boundary");

    const untrustedRunner = fakeRunner(() => processResult());
    const untrustedEnv = setup(untrustedRunner);
    const untrusted = await plan(
      untrustedEnv,
      "untrusted",
      "C:\\other\\project",
    );
    eq(untrusted.kind, "denied", "non-policy workspace is denied during resolution");
    eq(untrusted.reason, "resolution_failed", "untrusted path fails closed");
    eq(untrustedRunner.requests.length, 0, "untrusted path cannot reach process execution");

    const linkRoot = path.join(TRUSTED_ROOT, "linked-repo");
    const escapeRunner = fakeRunner(() => processResult());
    const escapeEnv = setup(
      escapeRunner,
      makeFileSystem({ [linkRoot]: ESCAPED_ROOT }),
    );
    const escaped = await plan(
      escapeEnv,
      "symlink-escape",
      linkRoot,
    );
    eq(escaped.kind, "denied", "canonical path escape is denied");
    eq(escapeRunner.requests.length, 0, "escaped root cannot launch Git");

    const outputRunner = fakeRunner(() => ({
      exitCode: null,
      termination: "output_limit",
      stdout: "x".repeat(1_024),
      stderr: "",
      outputBytes: GIT_STATUS_MAX_OUTPUT_BYTES + 1,
      startedAt: NOW,
      finishedAt: NOW + 1,
    }));
    const outputEnv = setup(outputRunner);
    const outputPlan = await plan(outputEnv, "output-limit");
    const bounded = await outputEnv.worker.runOnce();
    eq(outputPlan.kind, "queued", "bounded-output case reaches the worker");
    eq(bounded.state, "FAILED_FINAL", "output-limit termination fails safely");
    eq(bounded.outcomeCategory, "git_status_output_limit", "output limit has a stable category");
    eq(bounded.resultJson, null, "over-limit output is never exposed as a result");

    const invalidRunner = fakeRunner(() =>
      processResult("! unsupported\0"),
    );
    const invalidEnv = setup(invalidRunner);
    await plan(invalidEnv, "invalid-output");
    const unknown = await invalidEnv.worker.runOnce();
    eq(unknown.state, "UNKNOWN", "unparseable post-execution output is conservative");
    eq(unknown.attemptCount, 1, "invalid output records the attempted execution");
    eq(await invalidEnv.worker.runOnce(), null, "unknown execution is never blindly retried");
    eq(invalidRunner.requests.length, 1, "invalid result causes no duplicate process");

    const crashRunner = fakeRunner(() => processResult());
    const crashEnv = setup(crashRunner);
    const crashPlan = await plan(crashEnv, "worker-crash");
    crashEnv.journal.transition({
      transactionId: crashPlan.transaction.transactionId,
      expectedState: "QUEUED",
      nextState: "EXECUTING",
      kind: "action.execution_started",
      occurredAt: NOW,
      payload: { attempt: 1 },
      patch: { attemptCount: 1 },
    });
    const recovered = await crashEnv.worker.runOnce();
    eq(recovered.state, "UNKNOWN", "recovered in-flight action is never re-executed");
    eq(recovered.errorCategory, "recovery_required", "crash ambiguity is explicit");
    eq(crashRunner.requests.length, 0, "crash recovery launches no duplicate process");
    eq(
      crashEnv.journal.events(recovered.transactionId)
        .filter((event) => event.kind === "action.execution_started")
        .length,
      1,
      "crash recovery preserves exactly one execution-start event",
    );

    const verifyRunner = fakeRunner(() => processResult());
    const verifyEnv = setup(verifyRunner);
    const verifyPlan = await plan(verifyEnv, "verify-recovery");
    let verifyTransaction = verifyEnv.journal.transition({
      transactionId: verifyPlan.transaction.transactionId,
      expectedState: "QUEUED",
      nextState: "EXECUTING",
      kind: "action.execution_started",
      occurredAt: NOW,
      payload: { attempt: 1 },
      patch: { attemptCount: 1 },
    });
    verifyTransaction = verifyEnv.journal.transition({
      transactionId: verifyTransaction.transactionId,
      expectedState: "EXECUTING",
      nextState: "COMMIT_OBSERVED",
      kind: "action.commit_observed",
      occurredAt: NOW,
      payload: { evidenceRef: "git-status-recovery" },
      patch: { commitObservedAt: NOW },
    });
    const recoveredResult = parseGitStatusPorcelainV2(
      successfulStatusOutput(),
      JSON.parse(verifyTransaction.resolvedJson).executionInput.workspaceId,
    );
    const recoveryReceipt = {
      receiptId: "receipt-verify-recovery",
      idempotencyKey: verifyTransaction.idempotencyKey,
      commitObserved: true,
      committedAt: NOW,
      evidenceRef: "git-status-recovery",
      output: {
        process: {
          exitCode: 0,
          termination: "exit",
          outputBytes: Buffer.byteLength(successfulStatusOutput()),
        },
        result: recoveredResult,
        evidenceHash: "b".repeat(64),
      },
    };
    const receiptJson = assertBoundedActionJson(
      recoveryReceipt,
      "test receipt",
    );
    verifyEnv.journal.transition({
      transactionId: verifyTransaction.transactionId,
      expectedState: "COMMIT_OBSERVED",
      nextState: "VERIFYING",
      kind: "action.verification_started",
      occurredAt: NOW,
      payload: { receiptHash: hashActionValue(recoveryReceipt) },
      patch: {
        receiptJson,
        receiptHash: hashActionValue(recoveryReceipt),
      },
    });
    const verifyRecovered = await verifyEnv.worker.runOnce();
    eq(verifyRecovered.state, "VERIFIED", "durable receipt resumes verification after crash");
    eq(verifyRunner.requests.length, 0, "verification recovery does not repeat execution");

    const manyRecords = [];
    const recordHash = "c".repeat(40);
    for (let index = 0; index < GIT_STATUS_MAX_FILES + 50; index += 1) {
      manyRecords.push(
        `1 .M N... 100644 100644 100644 ${recordHash} ${recordHash} src/${String(index).padStart(3, "0")}-${"x".repeat(300)}.ts`,
      );
    }
    const largeParsed = parseGitStatusPorcelainV2(
      `${manyRecords.join("\0")}\0`,
      "d".repeat(64),
    );
    ok(largeParsed.truncated, "large valid result is explicitly truncated");
    eq(largeParsed.counts.total, GIT_STATUS_MAX_FILES + 50, "truncation preserves the total count");
    ok(largeParsed.files.length <= GIT_STATUS_MAX_FILES, "file list obeys its item bound");
    ok(
      Buffer.byteLength(JSON.stringify(largeParsed)) <=
        GIT_STATUS_MAX_RESULT_BYTES,
      "typed result obeys its serialized byte bound",
    );
    let rejectedEscape = false;
    try {
      parseGitStatusPorcelainV2(
        `? nested/../../escape.txt\0`,
        "e".repeat(64),
      );
    } catch {
      rejectedEscape = true;
    }
    ok(rejectedEscape, "porcelain path traversal is rejected");
    let rejectedOversize = false;
    try {
      parseGitStatusPorcelainV2(
        "x".repeat(GIT_STATUS_MAX_OUTPUT_BYTES + 1),
        "f".repeat(64),
      );
    } catch {
      rejectedOversize = true;
    }
    ok(rejectedOversize, "parser rejects raw output above the hard limit");

    const runnerSource = fs.readFileSync(
      path.join(
        ROOT,
        "src/main/agent/actions/fixed-process-runner.ts",
      ),
      "utf8",
    );
    ok(/shell:\s*false/u.test(runnerSource), "fixed runner disables shell execution");
    ok(/windowsHide:\s*true/u.test(runnerSource), "fixed runner creates no interactive window");

    const realRunner = new NodeFixedProcessRunner();
    const liveSignal = new AbortController();
    const liveVersion = await realRunner.run({
      executablePath: GIT_EXE,
      arguments: ["--version"],
      cwd: ROOT,
      timeoutMs: 2_000,
      maxOutputBytes: 4_096,
      signal: liveSignal.signal,
      environment: {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_PAGER: "cat",
      },
    });
    eq(liveVersion.termination, "exit", "fixed process runner launches trusted executable");
    eq(liveVersion.exitCode, 0, "trusted Git process exits successfully");
    ok(/^git version /u.test(liveVersion.stdout), "fixed runner captures bounded stdout");

    const liveOutputLimit = await realRunner.run({
      executablePath: GIT_EXE,
      arguments: ["help", "-a"],
      cwd: ROOT,
      timeoutMs: 5_000,
      maxOutputBytes: 1_024,
      signal: liveSignal.signal,
      environment: {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_PAGER: "cat",
      },
    });
    eq(liveOutputLimit.termination, "output_limit", "real process is stopped at output bound");
    ok(liveOutputLimit.outputBytes > 1_024, "runner observes the over-limit byte count");
    ok(
      Buffer.byteLength(liveOutputLimit.stdout) +
          Buffer.byteLength(liveOutputLimit.stderr) <=
        1_024,
      "combined captured process output stays within the hard bound",
    );
  } finally {
    for (const db of databases) {
      if (db.open) db.close();
    }
  }
  report("V3 fixed developer Git-status action");
})().catch((error) => {
  for (const db of databases) {
    if (db.open) db.close();
  }
  console.error(error);
  process.exit(1);
});
