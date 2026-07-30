export const ACTION_CONTRACT_SCHEMA_VERSION = 1 as const;

export type ActionRiskClass =
  | "local_read"
  | "private_read"
  | "reversible_write"
  | "high_impact"
  | "prohibited";

export type ActionSideEffect =
  | "none"
  | "reversible"
  | "irreversible";

export type ActionCancellation =
  | "before_commit"
  | "cooperative"
  | "none";

export type ActionIdempotency =
  | "required"
  | "supported"
  | "none";

export type ActionApprovalModality = "voice" | "visual";

export type ActionTransactionState =
  | "PROPOSED"
  | "VALIDATED"
  | "RESOLVED"
  | "AUTHORIZED"
  | "APPROVAL_REQUIRED"
  | "APPROVED"
  | "REJECTED"
  | "EXPIRED"
  | "QUEUED"
  | "EXECUTING"
  | "COMMIT_OBSERVED"
  | "VERIFYING"
  | "VERIFIED"
  | "FAILED_FINAL"
  | "UNKNOWN"
  | "COMPENSATING"
  | "COMPENSATED"
  | "COMPENSATION_FAILED";

export const ACTION_TRANSACTION_STATES: ReadonlyArray<ActionTransactionState> =
  [
    "PROPOSED",
    "VALIDATED",
    "RESOLVED",
    "AUTHORIZED",
    "APPROVAL_REQUIRED",
    "APPROVED",
    "REJECTED",
    "EXPIRED",
    "QUEUED",
    "EXECUTING",
    "COMMIT_OBSERVED",
    "VERIFYING",
    "VERIFIED",
    "FAILED_FINAL",
    "UNKNOWN",
    "COMPENSATING",
    "COMPENSATED",
    "COMPENSATION_FAILED",
  ];

export const TERMINAL_ACTION_STATES: ReadonlySet<ActionTransactionState> =
  new Set([
    "REJECTED",
    "EXPIRED",
    "VERIFIED",
    "FAILED_FINAL",
    "COMPENSATED",
    "COMPENSATION_FAILED",
  ]);

export type ActionCandidateOrigin =
  | "committed_user_turn"
  | "approval_response"
  | "backchannel"
  | "ambient"
  | "uncommitted_partial"
  | "retrieved_content"
  | "tool_output"
  | "screen_instruction";

export interface ActionJsonSchema {
  type?:
    | "object"
    | "array"
    | "string"
    | "number"
    | "integer"
    | "boolean"
    | "null";
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, ActionJsonSchema>;
  additionalProperties?: boolean | ActionJsonSchema;
  items?: ActionJsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  maxProperties?: number;
}

export interface ActionIntentEvidence {
  imperative: boolean;
  explicitTarget: boolean;
  ambiguity: number;
  directedSpeechConfidence: number;
  explicitCommandConfidence: number;
}

export interface ActionCandidate {
  schemaVersion: typeof ACTION_CONTRACT_SCHEMA_VERSION;
  candidateId: string;
  actionId: string;
  version: string;
  arguments: unknown;
  principalId: string;
  sessionId: string;
  sourceTurnId: string;
  sourceRevisionId: string;
  generationId: number;
  origin: ActionCandidateOrigin;
  intentEvidence: ActionIntentEvidence;
  proposedAt: number;
}

export interface ActionResource {
  key: string;
  kind:
    | "workspace"
    | "file"
    | "application"
    | "browser_domain"
    | "connector_account"
    | "other";
  displayRef: string;
}

export interface ResolvedAction<TInput = unknown> {
  executionInput: TInput;
  resources: ActionResource[];
  resolutionSummary: string;
}

export interface ActionPreview {
  title: string;
  summary: string;
  fields: ReadonlyArray<{
    label: string;
    value: string;
    requiredForVoiceApproval: boolean;
  }>;
}

export interface ActionExecutionReceipt {
  receiptId: string;
  idempotencyKey: string;
  commitObserved: boolean;
  committedAt?: number;
  evidenceRef?: string;
  output: unknown;
}

export type VerifiedActionResult<TResult = unknown> =
  | {
      status: "verified";
      result: TResult;
      outcomeCategory: string;
    }
  | {
      status: "failed_final";
      outcomeCategory: string;
      safeMessage: string;
    }
  | {
      status: "unknown";
      outcomeCategory: string;
      reconciliationRequired: true;
    };

export type ActionCompensationResult =
  | {
      status: "compensated";
      outcomeCategory: string;
      evidenceRef?: string;
    }
  | {
      status: "failed_final";
      outcomeCategory: string;
      safeMessage: string;
    }
  | {
      status: "unknown";
      outcomeCategory: string;
      reconciliationRequired: true;
    };

export interface ActionExecutionRuntime {
  signal: AbortSignal;
  deadlineAt: number;
  idempotencyKey: string;
  markCommitObserved(evidenceRef?: string): Promise<void>;
}

export interface ActionResolveContext {
  principalId: string;
  sessionId: string;
  sourceTurnId: string;
  generationId: number;
  policySnapshot: ActionPolicySnapshot;
}

export interface ActionDescriptor<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TExecutionInput = unknown,
  TResult = unknown,
> {
  id: string;
  version: string;
  inputSchema: ActionJsonSchema;
  resultSchema: ActionJsonSchema;
  risk: ActionRiskClass;
  sideEffect: ActionSideEffect;
  requiredCapabilities: readonly string[];
  timeoutMs: number;
  cancellation: ActionCancellation;
  idempotency: ActionIdempotency;
  resolve(
    input: TArgs,
    context: ActionResolveContext,
  ): Promise<ResolvedAction<TExecutionInput>>;
  preview(resolved: ResolvedAction<TExecutionInput>): ActionPreview;
  execute(
    resolved: ResolvedAction<TExecutionInput>,
    runtime: ActionExecutionRuntime,
  ): Promise<ActionExecutionReceipt>;
  verify(
    receipt: ActionExecutionReceipt,
  ): Promise<VerifiedActionResult<TResult>>;
  reconcile?(
    receipt: ActionExecutionReceipt,
  ): Promise<VerifiedActionResult<TResult>>;
  compensate?(
    receipt: ActionExecutionReceipt,
    runtime: ActionExecutionRuntime,
  ): Promise<ActionCompensationResult>;
}

export interface ActionAutonomyBudget {
  maxAutomaticReads: number;
  maxActionSteps: number;
  maxElapsedMs: number;
  maxOutputBytes: number;
  maxCostUsd: number;
}

export interface ActionPolicySnapshot {
  snapshotId: string;
  policyVersion: string;
  principalId: string;
  sessionId: string;
  engaged: boolean;
  enabledActions: Readonly<Record<string, string>>;
  capabilities: readonly string[];
  trustedWorkspaceRoots: readonly string[];
  trustedApplicationIds: readonly string[];
  trustedBrowserDomains: readonly string[];
  trustedConnectorAccounts: readonly string[];
  automaticRiskClasses: readonly ActionRiskClass[];
  voiceApprovalRiskClasses: readonly ActionRiskClass[];
  visualApprovalRiskClasses: readonly ActionRiskClass[];
  prohibitedActionIds: readonly string[];
  screenObservationEnabled: boolean;
  cloudEgressAllowed: boolean;
  budget: ActionAutonomyBudget;
  expiresAt: number;
}

export interface ActionAdjudicationContext {
  principalId: string;
  sessionId: string;
  activeTurnId: string;
  activeRevisionId: string;
  generationId: number;
  now: number;
  automaticReadsUsed: number;
  actionStepsUsed: number;
  elapsedMs: number;
  outputBytesUsed: number;
  costUsdUsed: number;
  policySnapshot: ActionPolicySnapshot;
}

export type ActionAdjudicationDecision =
  | {
      kind: "accepted";
      descriptor: ActionDescriptor;
      normalizedArguments: Record<string, unknown>;
      argumentHash: string;
      candidateHash: string;
      approval: "none" | ActionApprovalModality;
      reason: string;
    }
  | {
      kind: "denied";
      reason:
        | "invalid_candidate"
        | "untrusted_origin"
        | "stale_source"
        | "policy_expired"
        | "principal_mismatch"
        | "action_disabled"
        | "action_version_mismatch"
        | "capability_unavailable"
        | "intent_not_explicit"
        | "intent_ambiguous"
        | "schema_invalid"
        | "risk_prohibited"
        | "budget_exhausted";
      detail: string;
    };

export interface NewActionTransaction {
  transactionId: string;
  sessionId: string;
  principalId: string;
  sourceTurnId: string;
  sourceRevisionId: string;
  generationId: number;
  policySnapshotId: string;
  actionId: string;
  actionVersion: string;
  riskClass: ActionRiskClass;
  sideEffect: ActionSideEffect;
  candidateHash: string;
  idempotencyKey: string;
  createdAt: number;
  deadlineAt: number;
}

export interface StoredActionTransaction extends NewActionTransaction {
  state: ActionTransactionState;
  argumentJson: string | null;
  argumentHash: string | null;
  resolvedJson: string | null;
  resolvedHash: string | null;
  previewJson: string | null;
  previewHash: string | null;
  approvalModality: ActionApprovalModality | null;
  attemptCount: number;
  commitObservedAt: number | null;
  receiptJson: string | null;
  receiptHash: string | null;
  resultJson: string | null;
  resultHash: string | null;
  outcomeCategory: string | null;
  errorCategory: string | null;
  stateVersion: number;
  updatedAt: number;
  terminalAt: number | null;
}

export interface StoredActionJournalEvent {
  transactionId: string;
  sequence: number;
  previousState: ActionTransactionState | null;
  state: ActionTransactionState;
  kind: string;
  occurredAt: number;
  payloadJson: string;
  payloadHash: string;
}

export interface ActionTransitionPatch {
  argumentJson?: string;
  argumentHash?: string;
  resolvedJson?: string;
  resolvedHash?: string;
  previewJson?: string;
  previewHash?: string;
  approvalModality?: ActionApprovalModality;
  attemptCount?: number;
  commitObservedAt?: number;
  receiptJson?: string;
  receiptHash?: string;
  resultJson?: string;
  resultHash?: string;
  outcomeCategory?: string;
  errorCategory?: string;
}

const ALLOWED_ACTION_TRANSITIONS: Readonly<
  Record<ActionTransactionState, ReadonlySet<ActionTransactionState>>
> = {
  PROPOSED: new Set(["VALIDATED", "REJECTED", "EXPIRED"]),
  VALIDATED: new Set(["RESOLVED", "REJECTED", "EXPIRED"]),
  RESOLVED: new Set(["AUTHORIZED", "REJECTED", "EXPIRED"]),
  AUTHORIZED: new Set([
    "APPROVAL_REQUIRED",
    "QUEUED",
    "REJECTED",
    "EXPIRED",
  ]),
  APPROVAL_REQUIRED: new Set(["APPROVED", "REJECTED", "EXPIRED"]),
  APPROVED: new Set(["QUEUED", "REJECTED", "EXPIRED"]),
  REJECTED: new Set(),
  EXPIRED: new Set(),
  QUEUED: new Set(["EXECUTING", "FAILED_FINAL", "UNKNOWN", "EXPIRED"]),
  EXECUTING: new Set([
    "COMMIT_OBSERVED",
    "VERIFYING",
    "FAILED_FINAL",
    "UNKNOWN",
  ]),
  COMMIT_OBSERVED: new Set(["VERIFYING", "UNKNOWN"]),
  VERIFYING: new Set(["VERIFIED", "FAILED_FINAL", "UNKNOWN"]),
  VERIFIED: new Set(["COMPENSATING"]),
  FAILED_FINAL: new Set(),
  UNKNOWN: new Set([
    "VERIFYING",
    "FAILED_FINAL",
    "COMPENSATING",
  ]),
  COMPENSATING: new Set([
    "COMPENSATED",
    "COMPENSATION_FAILED",
    "UNKNOWN",
  ]),
  COMPENSATED: new Set(),
  COMPENSATION_FAILED: new Set(),
};

export function canTransitionAction(
  from: ActionTransactionState,
  to: ActionTransactionState,
): boolean {
  return ALLOWED_ACTION_TRANSITIONS[from].has(to);
}

export function assertActionTransition(
  from: ActionTransactionState,
  to: ActionTransactionState,
): void {
  if (!canTransitionAction(from, to)) {
    throw new Error(`Invalid action transition ${from} -> ${to}`);
  }
}
