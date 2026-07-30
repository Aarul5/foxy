import {
  createHash,
  randomUUID,
  timingSafeEqual,
} from "crypto";
import type Database from "better-sqlite3";
import type {
  ActionApprovalModality,
  StoredActionTransaction,
} from "./contracts";
import {
  SqliteActionJournal,
  type ActionOutboxIntent,
} from "./journal";
import {
  canonicalActionJson,
  hashActionValue,
} from "./schema";

export type ActionApprovalState =
  | "pending"
  | "approved"
  | "consumed"
  | "rejected"
  | "expired"
  | "invalidated";

export interface ActionApprovalContext {
  principalId: string;
  sessionId: string;
  sourceTurnId: string;
  generationId: number;
  policySnapshotId: string;
}

export interface ActionApprovalToken {
  approvalId: string;
  nonce: string;
  bindingHash: string;
  expiresAt: number;
}

export interface StoredActionApproval {
  approvalId: string;
  transactionId: string;
  principalId: string;
  sessionId: string;
  sourceTurnId: string;
  generationId: number;
  policySnapshotId: string;
  actionId: string;
  actionVersion: string;
  argumentHash: string;
  previewHash: string;
  bindingHash: string;
  modality: ActionApprovalModality;
  state: ActionApprovalState;
  previewHeard: boolean;
  requiredFieldsHeard: boolean;
  visualEvidenceId: string | null;
  createdAt: number;
  expiresAt: number;
  approvedAt: number | null;
  consumedAt: number | null;
  invalidationReason: string | null;
}

export interface ApprovalEvidence {
  previewHeard: boolean;
  requiredFieldsHeard: boolean;
  visualEvidenceId?: string;
}

type ApprovalRow = {
  approval_id: string;
  transaction_id: string;
  principal_id: string;
  session_id: string;
  source_turn_id: string;
  generation_id: number;
  policy_snapshot_id: string;
  action_id: string;
  action_version: string;
  argument_hash: string;
  preview_hash: string;
  binding_hash: string;
  modality: string;
  state: string;
  preview_heard: number;
  required_fields_heard: number;
  visual_evidence_id: string | null;
  nonce_hash: string;
  created_at: number;
  expires_at: number;
  approved_at: number | null;
  consumed_at: number | null;
  invalidation_reason: string | null;
};

export class ActionApprovalError extends Error {
  constructor(readonly reason: string) {
    super(`Action approval denied: ${reason}`);
    this.name = "ActionApprovalError";
  }
}

export interface PersistentActionAuthorizationOptions {
  now?: () => number;
  idFactory?: () => string;
  ttlMs?: number;
}

/**
 * Persistent, exact-binding, one-use authorization. Plaintext nonces are
 * returned to the trusted caller only and never stored in SQLite.
 */
export class PersistentActionAuthorization {
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly ttlMs: number;

  constructor(
    private readonly db: Database.Database,
    private readonly journal: SqliteActionJournal,
    options: PersistentActionAuthorizationOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.ttlMs = Math.max(
      5_000,
      Math.min(10 * 60_000, options.ttlMs ?? 60_000),
    );
  }

  create(
    transactionId: string,
    context: ActionApprovalContext,
  ): ActionApprovalToken {
    const transaction = this.requireApprovable(
      transactionId,
      context,
    );
    if (
      !transaction.argumentHash ||
      !transaction.previewHash ||
      !transaction.approvalModality
    ) {
      throw new ActionApprovalError(
        "transaction-binding-incomplete",
      );
    }
    const now = this.now();
    const expiresAt = Math.min(
      transaction.deadlineAt,
      now + this.ttlMs,
    );
    if (expiresAt <= now) {
      throw new ActionApprovalError("transaction-expired");
    }
    const binding = approvalBinding(transaction);
    const bindingHash = hashActionValue(binding);
    const nonce = this.idFactory();
    const existing = this.byTransaction(transactionId);
    if (existing) {
      if (
        existing.state !== "pending" ||
        existing.bindingHash !== bindingHash
      ) {
        throw new ActionApprovalError(
          "approval-already-finalized",
        );
      }
      this.db
        .prepare(
          `UPDATE action_approvals
           SET nonce_hash = ?, expires_at = ?,
               invalidation_reason = 'nonce-rotated'
           WHERE approval_id = ? AND state = 'pending'`,
        )
        .run(
          hashNonce(existing.approvalId, nonce),
          expiresAt,
          existing.approvalId,
        );
      return {
        approvalId: existing.approvalId,
        nonce,
        bindingHash,
        expiresAt,
      };
    }
    const approvalId = this.idFactory();
    assertId(approvalId, "approvalId");
    assertId(nonce, "approval nonce");
    this.db
      .prepare(
        `INSERT INTO action_approvals (
          approval_id, transaction_id, principal_id, session_id,
          source_turn_id, generation_id, policy_snapshot_id,
          action_id, action_version, argument_hash, preview_hash,
          binding_hash, modality, state, preview_heard,
          required_fields_heard, nonce_hash, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?, ?)`,
      )
      .run(
        approvalId,
        transaction.transactionId,
        transaction.principalId,
        transaction.sessionId,
        transaction.sourceTurnId,
        transaction.generationId,
        transaction.policySnapshotId,
        transaction.actionId,
        transaction.actionVersion,
        transaction.argumentHash,
        transaction.previewHash,
        bindingHash,
        transaction.approvalModality,
        hashNonce(approvalId, nonce),
        now,
        expiresAt,
      );
    return { approvalId, nonce, bindingHash, expiresAt };
  }

  approve(
    token: ActionApprovalToken,
    context: ActionApprovalContext,
    evidence: ApprovalEvidence,
  ): StoredActionApproval {
    validateToken(token);
    validateEvidence(evidence);
    const approve = this.db.transaction(() => {
      const row = this.requireRow(token.approvalId);
      this.assertUsable(row, token, context, "pending");
      if (
        row.modality === "voice" &&
        (!evidence.previewHeard ||
          !evidence.requiredFieldsHeard)
      ) {
        throw new ActionApprovalError(
          "voice-preview-not-fully-heard",
        );
      }
      if (
        row.modality === "visual" &&
        !evidence.visualEvidenceId
      ) {
        throw new ActionApprovalError(
          "visual-evidence-required",
        );
      }
      const now = this.now();
      const updated = this.db
        .prepare(
          `UPDATE action_approvals SET
            state = 'approved', preview_heard = ?,
            required_fields_heard = ?, visual_evidence_id = ?,
            approved_at = ?, invalidation_reason = NULL
           WHERE approval_id = ? AND state = 'pending'`,
        )
        .run(
          evidence.previewHeard ? 1 : 0,
          evidence.requiredFieldsHeard ? 1 : 0,
          evidence.visualEvidenceId ?? null,
          now,
          token.approvalId,
        );
      if (updated.changes !== 1) {
        throw new ActionApprovalError(
          "approval-state-race",
        );
      }
      this.journal.transition({
        transactionId: row.transaction_id,
        expectedState: "APPROVAL_REQUIRED",
        nextState: "APPROVED",
        kind: "action.approved",
        occurredAt: now,
        payload: {
          approvalId: row.approval_id,
          modality: row.modality,
          bindingHash: row.binding_hash,
        },
      });
      return this.require(token.approvalId);
    });
    return approve();
  }

  consumeAndQueue(
    token: ActionApprovalToken,
    context: ActionApprovalContext,
    outbox: ActionOutboxIntent,
  ): StoredActionTransaction {
    validateToken(token);
    const consume = this.db.transaction(() => {
      const row = this.requireRow(token.approvalId);
      this.assertUsable(row, token, context, "approved");
      const now = this.now();
      const updated = this.db
        .prepare(
          `UPDATE action_approvals SET
            state = 'consumed', consumed_at = ?
           WHERE approval_id = ? AND state = 'approved'`,
        )
        .run(now, token.approvalId);
      if (updated.changes !== 1) {
        throw new ActionApprovalError(
          "approval-state-race",
        );
      }
      return this.journal.transition({
        transactionId: row.transaction_id,
        expectedState: "APPROVED",
        nextState: "QUEUED",
        kind: "action.execution_requested",
        occurredAt: now,
        payload: {
          approvalId: row.approval_id,
          bindingHash: row.binding_hash,
        },
        outbox,
      });
    });
    return consume();
  }

  reject(
    token: ActionApprovalToken,
    context: ActionApprovalContext,
    reason = "user_rejected",
  ): StoredActionApproval {
    validateToken(token);
    assertReason(reason);
    const reject = this.db.transaction(() => {
      const row = this.requireRow(token.approvalId);
      this.assertUsable(row, token, context, "pending");
      const now = this.now();
      this.db
        .prepare(
          `UPDATE action_approvals SET
            state = 'rejected', invalidation_reason = ?
           WHERE approval_id = ? AND state = 'pending'`,
        )
        .run(reason, token.approvalId);
      this.journal.transition({
        transactionId: row.transaction_id,
        expectedState: "APPROVAL_REQUIRED",
        nextState: "REJECTED",
        kind: "action.rejected",
        occurredAt: now,
        payload: { reason },
        patch: { errorCategory: reason },
      });
      return this.require(token.approvalId);
    });
    return reject();
  }

  invalidate(
    transactionId: string,
    reason: string,
    occurredAt = this.now(),
  ): StoredActionApproval {
    assertId(transactionId, "transactionId");
    assertReason(reason);
    if (!Number.isSafeInteger(occurredAt) || occurredAt < 0) {
      throw new ActionApprovalError("invalid-occurred-at");
    }
    const invalidate = this.db.transaction(() => {
      const approval = this.byTransaction(transactionId);
      if (!approval) {
        throw new ActionApprovalError("unknown-approval");
      }
      if (
        approval.state !== "pending" &&
        approval.state !== "approved"
      ) {
        throw new ActionApprovalError(
          `state-${approval.state}`,
        );
      }
      this.db
        .prepare(
          `UPDATE action_approvals SET
            state = 'invalidated', invalidation_reason = ?
           WHERE approval_id = ?
             AND state IN ('pending', 'approved')`,
        )
        .run(reason, approval.approvalId);
      const transaction = this.journal.require(transactionId);
      if (
        transaction.state === "APPROVAL_REQUIRED" ||
        transaction.state === "APPROVED"
      ) {
        this.journal.transition({
          transactionId,
          expectedState: transaction.state,
          nextState: "REJECTED",
          kind: "action.approval_invalidated",
          occurredAt,
          payload: { reason },
          patch: { errorCategory: reason },
        });
      }
      return this.require(approval.approvalId);
    });
    return invalidate();
  }

  expirePending(now = this.now()): number {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("Invalid action approval expiry time");
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM action_approvals
         WHERE state IN ('pending', 'approved') AND expires_at <= ?
         ORDER BY expires_at, approval_id`,
      )
      .all(now) as ApprovalRow[];
    let expired = 0;
    for (const row of rows) {
      const expire = this.db.transaction(() => {
        const current = this.requireRow(row.approval_id);
        if (
          current.state !== "pending" &&
          current.state !== "approved"
        ) {
          return false;
        }
        this.db
          .prepare(
            `UPDATE action_approvals SET
              state = 'expired', invalidation_reason = 'expired'
             WHERE approval_id = ?
               AND state IN ('pending', 'approved')`,
          )
          .run(row.approval_id);
        const transaction = this.journal.require(
          row.transaction_id,
        );
        if (
          transaction.state === "APPROVAL_REQUIRED" ||
          transaction.state === "APPROVED"
        ) {
          this.journal.transition({
            transactionId: transaction.transactionId,
            expectedState: transaction.state,
            nextState: "EXPIRED",
            kind: "action.approval_expired",
            occurredAt: now,
            payload: { approvalId: row.approval_id },
            patch: { errorCategory: "approval_expired" },
          });
        }
        return true;
      });
      if (expire()) expired += 1;
    }
    return expired;
  }

  get(approvalId: string): StoredActionApproval | null {
    assertId(approvalId, "approvalId");
    const row = this.db
      .prepare(
        "SELECT * FROM action_approvals WHERE approval_id = ?",
      )
      .get(approvalId) as ApprovalRow | undefined;
    return row ? mapApproval(row) : null;
  }

  byTransaction(
    transactionId: string,
  ): StoredActionApproval | null {
    assertId(transactionId, "transactionId");
    const row = this.db
      .prepare(
        "SELECT * FROM action_approvals WHERE transaction_id = ?",
      )
      .get(transactionId) as ApprovalRow | undefined;
    return row ? mapApproval(row) : null;
  }

  private require(approvalId: string): StoredActionApproval {
    const approval = this.get(approvalId);
    if (!approval) {
      throw new ActionApprovalError("unknown-approval");
    }
    return approval;
  }

  private requireRow(approvalId: string): ApprovalRow {
    const row = this.db
      .prepare(
        "SELECT * FROM action_approvals WHERE approval_id = ?",
      )
      .get(approvalId) as ApprovalRow | undefined;
    if (!row) throw new ActionApprovalError("unknown-approval");
    mapApproval(row);
    return row;
  }

  private requireApprovable(
    transactionId: string,
    context: ActionApprovalContext,
  ): StoredActionTransaction {
    validateContext(context);
    const transaction = this.journal.require(transactionId);
    if (transaction.state !== "APPROVAL_REQUIRED") {
      throw new ActionApprovalError(
        `transaction-state-${transaction.state.toLowerCase()}`,
      );
    }
    const mismatch = transactionContextMismatch(
      transaction,
      context,
    );
    if (mismatch) throw new ActionApprovalError(mismatch);
    return transaction;
  }

  private assertUsable(
    row: ApprovalRow,
    token: ActionApprovalToken,
    context: ActionApprovalContext,
    state: "pending" | "approved",
  ): void {
    validateContext(context);
    const now = this.now();
    if (now >= row.expires_at) {
      throw new ActionApprovalError("expired");
    }
    if (row.state !== state) {
      throw new ActionApprovalError(`state-${row.state}`);
    }
    if (
      token.bindingHash !== row.binding_hash ||
      !safeHashEqual(
        hashNonce(row.approval_id, token.nonce),
        row.nonce_hash,
      )
    ) {
      throw new ActionApprovalError("token-mismatch");
    }
    const transaction = this.journal.require(
      row.transaction_id,
    );
    const mismatch = transactionContextMismatch(
      transaction,
      context,
    );
    if (mismatch) throw new ActionApprovalError(mismatch);
    if (
      transaction.argumentHash !== row.argument_hash ||
      transaction.previewHash !== row.preview_hash ||
      hashActionValue(approvalBinding(transaction)) !==
        row.binding_hash
    ) {
      throw new ActionApprovalError("binding-mutated");
    }
  }
}

function approvalBinding(
  transaction: StoredActionTransaction,
): Record<string, unknown> {
  return {
    transactionId: transaction.transactionId,
    principalId: transaction.principalId,
    sessionId: transaction.sessionId,
    sourceTurnId: transaction.sourceTurnId,
    generationId: transaction.generationId,
    policySnapshotId: transaction.policySnapshotId,
    actionId: transaction.actionId,
    actionVersion: transaction.actionVersion,
    argumentHash: transaction.argumentHash,
    previewHash: transaction.previewHash,
    modality: transaction.approvalModality,
  };
}

function transactionContextMismatch(
  transaction: StoredActionTransaction,
  context: ActionApprovalContext,
): string | null {
  if (transaction.principalId !== context.principalId) {
    return "wrong-principal";
  }
  if (transaction.sessionId !== context.sessionId) {
    return "wrong-session";
  }
  if (transaction.sourceTurnId !== context.sourceTurnId) {
    return "wrong-turn";
  }
  if (transaction.generationId !== context.generationId) {
    return "wrong-generation";
  }
  if (
    transaction.policySnapshotId !== context.policySnapshotId
  ) {
    return "policy-changed";
  }
  return null;
}

function hashNonce(approvalId: string, nonce: string): string {
  return createHash("sha256")
    .update(`${approvalId}\0${nonce}`)
    .digest("hex");
}

function safeHashEqual(left: string, right: string): boolean {
  if (
    !/^[a-f0-9]{64}$/.test(left) ||
    !/^[a-f0-9]{64}$/.test(right)
  ) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(left, "hex"),
    Buffer.from(right, "hex"),
  );
}

function mapApproval(row: ApprovalRow): StoredActionApproval {
  const modality =
    row.modality === "voice" || row.modality === "visual"
      ? row.modality
      : undefined;
  const states = new Set<ActionApprovalState>([
    "pending",
    "approved",
    "consumed",
    "rejected",
    "expired",
    "invalidated",
  ]);
  if (
    !modality ||
    !states.has(row.state as ActionApprovalState) ||
    !/^[a-f0-9]{64}$/.test(row.argument_hash) ||
    !/^[a-f0-9]{64}$/.test(row.preview_hash) ||
    !/^[a-f0-9]{64}$/.test(row.binding_hash) ||
    !/^[a-f0-9]{64}$/.test(row.nonce_hash)
  ) {
    throw new ActionApprovalError(
      "approval-row-integrity",
    );
  }
  return {
    approvalId: row.approval_id,
    transactionId: row.transaction_id,
    principalId: row.principal_id,
    sessionId: row.session_id,
    sourceTurnId: row.source_turn_id,
    generationId: row.generation_id,
    policySnapshotId: row.policy_snapshot_id,
    actionId: row.action_id,
    actionVersion: row.action_version,
    argumentHash: row.argument_hash,
    previewHash: row.preview_hash,
    bindingHash: row.binding_hash,
    modality,
    state: row.state as ActionApprovalState,
    previewHeard: row.preview_heard === 1,
    requiredFieldsHeard: row.required_fields_heard === 1,
    visualEvidenceId: row.visual_evidence_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    approvedAt: row.approved_at,
    consumedAt: row.consumed_at,
    invalidationReason: row.invalidation_reason,
  };
}

function validateContext(context: ActionApprovalContext): void {
  if (
    !context ||
    ![
      context.principalId,
      context.sessionId,
      context.sourceTurnId,
      context.policySnapshotId,
    ].every((value) => typeof value === "string" && ID.test(value)) ||
    !Number.isSafeInteger(context.generationId) ||
    context.generationId < 0
  ) {
    throw new ActionApprovalError("invalid-context");
  }
}

function validateToken(token: ActionApprovalToken): void {
  if (
    !token ||
    !ID.test(token.approvalId) ||
    !ID.test(token.nonce) ||
    !/^[a-f0-9]{64}$/.test(token.bindingHash) ||
    !Number.isSafeInteger(token.expiresAt)
  ) {
    throw new ActionApprovalError("invalid-token");
  }
}

function validateEvidence(evidence: ApprovalEvidence): void {
  if (
    !evidence ||
    typeof evidence.previewHeard !== "boolean" ||
    typeof evidence.requiredFieldsHeard !== "boolean" ||
    (evidence.visualEvidenceId !== undefined &&
      !ID.test(evidence.visualEvidenceId))
  ) {
    throw new ActionApprovalError("invalid-evidence");
  }
}

function assertId(value: string, field: string): void {
  if (!ID.test(value)) {
    throw new ActionApprovalError(`invalid-${field}`);
  }
}

function assertReason(reason: string): void {
  if (
    typeof reason !== "string" ||
    reason.length < 1 ||
    reason.length > 128
  ) {
    throw new ActionApprovalError("invalid-reason");
  }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// Exported for deterministic audit/evaluation fixtures.
export function canonicalActionApprovalBinding(
  transaction: StoredActionTransaction,
): string {
  return canonicalActionJson(approvalBinding(transaction));
}
