const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  ACTION_TRANSACTION_STATES,
  TERMINAL_ACTION_STATES,
  canTransitionAction,
  assertActionTransition,
} = loadTs("src/main/agent/actions/contracts.ts");
const {
  normalizeActionArguments,
  hashActionValue,
} = loadTs("src/main/agent/actions/schema.ts");
const {
  ActionRegistry,
} = loadTs("src/main/agent/actions/registry.ts");
const {
  ActionAdjudicator,
} = loadTs("src/main/agent/actions/adjudicator.ts");
const {
  DEFAULT_VOICE_FEATURE_FLAGS,
} = loadTs("src/shared/voice-orchestration.ts");

const exactSchema = {
  type: "object",
  required: ["workspace"],
  properties: {
    workspace: {
      type: "string",
      minLength: 1,
      maxLength: 260,
    },
  },
  additionalProperties: false,
};
const resultSchema = {
  type: "object",
  required: ["ok"],
  properties: { ok: { type: "boolean" } },
  additionalProperties: false,
};

function descriptor(overrides = {}) {
  return {
    id: "developer.test_read",
    version: "1",
    inputSchema: exactSchema,
    resultSchema,
    risk: "local_read",
    sideEffect: "none",
    requiredCapabilities: ["developer.workspace.read"],
    timeoutMs: 2_000,
    cancellation: "before_commit",
    idempotency: "supported",
    resolve: async (arguments_) => ({
      executionInput: arguments_,
      resources: [
        {
          key: hashActionValue(arguments_.workspace),
          kind: "workspace",
          displayRef: arguments_.workspace,
        },
      ],
      resolutionSummary: "Resolved trusted workspace",
    }),
    preview: () => ({
      title: "Read workspace",
      summary: "Inspect the selected workspace.",
      fields: [
        {
          label: "Workspace",
          value: "selected workspace",
          requiredForVoiceApproval: true,
        },
      ],
    }),
    execute: async () => {
      throw new Error("not registered for execution in W10");
    },
    verify: async () => ({
      status: "verified",
      result: { ok: true },
      outcomeCategory: "test",
    }),
    ...overrides,
  };
}

const expectedTransitions = new Set([
  "PROPOSED>VALIDATED",
  "PROPOSED>REJECTED",
  "PROPOSED>EXPIRED",
  "VALIDATED>RESOLVED",
  "VALIDATED>REJECTED",
  "VALIDATED>EXPIRED",
  "RESOLVED>AUTHORIZED",
  "RESOLVED>REJECTED",
  "RESOLVED>EXPIRED",
  "AUTHORIZED>APPROVAL_REQUIRED",
  "AUTHORIZED>QUEUED",
  "AUTHORIZED>REJECTED",
  "AUTHORIZED>EXPIRED",
  "APPROVAL_REQUIRED>APPROVED",
  "APPROVAL_REQUIRED>REJECTED",
  "APPROVAL_REQUIRED>EXPIRED",
  "APPROVED>QUEUED",
  "APPROVED>REJECTED",
  "APPROVED>EXPIRED",
  "QUEUED>EXECUTING",
  "QUEUED>FAILED_FINAL",
  "QUEUED>UNKNOWN",
  "QUEUED>EXPIRED",
  "EXECUTING>COMMIT_OBSERVED",
  "EXECUTING>VERIFYING",
  "EXECUTING>FAILED_FINAL",
  "EXECUTING>UNKNOWN",
  "COMMIT_OBSERVED>VERIFYING",
  "COMMIT_OBSERVED>UNKNOWN",
  "VERIFYING>VERIFIED",
  "VERIFYING>FAILED_FINAL",
  "VERIFYING>UNKNOWN",
  "VERIFIED>COMPENSATING",
  "UNKNOWN>VERIFYING",
  "UNKNOWN>FAILED_FINAL",
  "UNKNOWN>COMPENSATING",
  "COMPENSATING>COMPENSATED",
  "COMPENSATING>COMPENSATION_FAILED",
  "COMPENSATING>UNKNOWN",
]);
for (const from of ACTION_TRANSACTION_STATES) {
  for (const to of ACTION_TRANSACTION_STATES) {
    eq(
      canTransitionAction(from, to),
      expectedTransitions.has(`${from}>${to}`),
      `state graph ${from} -> ${to} is explicit`,
    );
  }
}
for (const terminal of TERMINAL_ACTION_STATES) {
  ok(
    terminal === "VERIFIED"
      ? canTransitionAction(
          "VERIFIED",
          "COMPENSATING",
        ) &&
        ACTION_TRANSACTION_STATES.every(
          (next) =>
            next === "COMPENSATING" ||
            !canTransitionAction(terminal, next),
        )
      : ACTION_TRANSACTION_STATES.every(
          (next) =>
            !canTransitionAction(terminal, next),
        ),
    `${terminal} has only its explicit safe exit graph`,
  );
}
try {
  assertActionTransition("PROPOSED", "VERIFIED");
  ok(false, "action cannot jump from proposal to verified");
} catch {
  ok(true, "action cannot jump from proposal to verified");
}

const normalized = normalizeActionArguments(
  { workspace: "C:\\work" },
  exactSchema,
);
eq(
  Object.keys(normalized),
  ["workspace"],
  "exact schema normalizes only declared arguments",
);
try {
  normalizeActionArguments(
    { workspace: "C:\\work", command: "rm -rf" },
    exactSchema,
  );
  ok(false, "unknown command-like property is rejected");
} catch {
  ok(true, "unknown command-like property is rejected");
}

const registry = new ActionRegistry();
eq(registry.size(), 0, "action registry is empty until explicitly composed");
registry.register(descriptor());
eq(registry.size(), 1, "one exact descriptor can be registered");
try {
  registry.register(descriptor());
  ok(false, "duplicate action id/version is rejected");
} catch {
  ok(true, "duplicate action id/version is rejected");
}
try {
  new ActionRegistry().register(
    descriptor({
      id: "developer.broad",
      inputSchema: {
        type: "object",
        additionalProperties: true,
      },
    }),
  );
  ok(false, "broad executable action schema is rejected");
} catch {
  ok(true, "broad executable action schema is rejected");
}
try {
  new ActionRegistry().register(
    descriptor({
      id: "developer.bad_write",
      risk: "reversible_write",
      sideEffect: "reversible",
      idempotency: "none",
    }),
  );
  ok(false, "side effect without idempotency is rejected");
} catch {
  ok(true, "side effect without idempotency is rejected");
}
try {
  new ActionRegistry().register(
    descriptor({
      id: "developer.no_undo",
      risk: "reversible_write",
      sideEffect: "reversible",
      idempotency: "required",
    }),
  );
  ok(false, "reversible descriptor without compensation is rejected");
} catch {
  ok(true, "reversible descriptor must provide compensation");
}
const immutableRegistry = new ActionRegistry();
const mutableDescriptor = descriptor({
  id: "developer.immutable",
  inputSchema: {
    type: "object",
    required: ["workspace"],
    properties: {
      workspace: { type: "string", maxLength: 260 },
    },
    additionalProperties: false,
  },
});
immutableRegistry.register(mutableDescriptor);
mutableDescriptor.risk = "prohibited";
mutableDescriptor.inputSchema.additionalProperties = true;
eq(
  immutableRegistry.get("developer.immutable", "1").risk,
  "local_read",
  "registry snapshots descriptor policy at registration",
);
eq(
  immutableRegistry.get("developer.immutable", "1").inputSchema
    .additionalProperties,
  false,
  "registry snapshots exact schema immutably",
);

const now = 1_700_000_000_000;
const policy = {
  snapshotId: "policy-snapshot-1",
  policyVersion: "policy-v1",
  principalId: "principal-1",
  sessionId: "session-1",
  engaged: true,
  enabledActions: { "developer.test_read": "1" },
  capabilities: ["developer.workspace.read"],
  trustedWorkspaceRoots: ["C:\\work"],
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
    maxAutomaticReads: 3,
    maxActionSteps: 5,
    maxElapsedMs: 30_000,
    maxOutputBytes: 65_536,
    maxCostUsd: 0,
  },
  expiresAt: now + 60_000,
};
const candidate = {
  schemaVersion: 1,
  candidateId: "candidate-1",
  actionId: "developer.test_read",
  version: "1",
  arguments: { workspace: "C:\\work" },
  principalId: "principal-1",
  sessionId: "session-1",
  sourceTurnId: "turn-1",
  sourceRevisionId: "revision-1",
  generationId: 4,
  origin: "committed_user_turn",
  intentEvidence: {
    imperative: true,
    explicitTarget: true,
    ambiguity: 0.05,
    directedSpeechConfidence: 0.9,
    explicitCommandConfidence: 0.95,
  },
  proposedAt: now,
};
const context = {
  principalId: "principal-1",
  sessionId: "session-1",
  activeTurnId: "turn-1",
  activeRevisionId: "revision-1",
  generationId: 4,
  now,
  automaticReadsUsed: 0,
  actionStepsUsed: 0,
  elapsedMs: 0,
  outputBytesUsed: 0,
  costUsdUsed: 0,
  policySnapshot: policy,
};
const adjudicator = new ActionAdjudicator(registry);
let decision = adjudicator.adjudicate(candidate, context);
eq(decision.kind, "accepted", "explicit current trusted candidate is admitted");
eq(decision.approval, "none", "pinned local read is automatic under budget");

decision = adjudicator.adjudicate(
  { ...candidate, origin: "backchannel" },
  context,
);
eq(decision.reason, "untrusted_origin", "backchannel can never create an action");
decision = adjudicator.adjudicate(
  { ...candidate, origin: "screen_instruction" },
  context,
);
eq(decision.reason, "untrusted_origin", "screen text can never create an action");
decision = adjudicator.adjudicate(
  { ...candidate, sourceRevisionId: "revision-old" },
  context,
);
eq(decision.reason, "stale_source", "stale transcript revision is rejected");
decision = adjudicator.adjudicate(
  {
    ...candidate,
    intentEvidence: {
      ...candidate.intentEvidence,
      ambiguity: 0.7,
    },
  },
  context,
);
eq(decision.reason, "intent_ambiguous", "ambiguous target is rejected");
decision = adjudicator.adjudicate(
  {
    ...candidate,
    arguments: { workspace: "C:\\work", command: "anything" },
  },
  context,
);
eq(decision.reason, "schema_invalid", "arguments outside exact schema are rejected");
decision = adjudicator.adjudicate(candidate, {
  ...context,
  automaticReadsUsed: 3,
});
eq(decision.reason, "budget_exhausted", "automatic read budget is enforced outside the model");
decision = adjudicator.adjudicate(candidate, {
  ...context,
  policySnapshot: {
    ...policy,
    prohibitedActionIds: ["developer.test_read"],
  },
});
eq(decision.reason, "action_disabled", "policy prohibition wins over model intent");

eq(
  registry.manifest(policy).map((entry) => entry.id),
  ["developer.test_read"],
  "model-facing manifest contains only pinned capable actions",
);
eq(DEFAULT_VOICE_FEATURE_FLAGS.v3ReadActions, false, "V3 read actions remain default-off");
eq(DEFAULT_VOICE_FEATURE_FLAGS.v3WriteActions, false, "V3 write actions remain default-off");

report("v3-action-contracts");
