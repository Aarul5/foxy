import type Database from "better-sqlite3";
import {
  ACTION_TRANSACTION_STATES,
  TERMINAL_ACTION_STATES,
  assertActionTransition,
  type ActionApprovalModality,
  type ActionRiskClass,
  type ActionSideEffect,
  type ActionTransactionState,
  type ActionTransitionPatch,
  type NewActionTransaction,
  type StoredActionJournalEvent,
  type StoredActionTransaction,
} from "./contracts";
import {
  assertBoundedActionJson,
  canonicalActionJson,
  hashActionValue,
} from "./schema";

export interface ActionOutboxIntent {
  outboxId: string;
  kind: "execute" | "verify" | "reconcile" | "compensate";
  payloadHash: string;
  availableAt: number;
}

export interface StoredActionOutbox {
  outboxId: string;
  transactionId: string;
  kind: ActionOutboxIntent["kind"];
  state: "pending" | "leased" | "done";
  payloadHash: string;
  availableAt: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

export interface ActionTransitionInput {
  transactionId: string;
  expectedState: ActionTransactionState;
  nextState: ActionTransactionState;
  kind: string;
  occurredAt: number;
  payload?: Readonly<Record<string, unknown>>;
  patch?: ActionTransitionPatch;
  outbox?: ActionOutboxIntent;
}

export class ActionJournalConflictError extends Error {
  constructor(
    readonly transactionId: string,
    readonly expected: ActionTransactionState,
    readonly actual: ActionTransactionState,
  ) {
    super(
      `Action journal conflict ${transactionId}: expected ${expected}, actual ${actual}`,
    );
    this.name = "ActionJournalConflictError";
  }
}

export class ActionJournalIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionJournalIntegrityError";
  }
}

type TransactionRow = {
  transaction_id: string;
  session_id: string;
  principal_id: string;
  source_turn_id: string;
  source_revision_id: string;
  generation_id: number;
  policy_snapshot_id: string;
  action_id: string;
  action_version: string;
  state: string;
  risk_class: string;
  side_effect: string;
  candidate_hash: string;
  argument_json: string | null;
  argument_hash: string | null;
  resolved_json: string | null;
  resolved_hash: string | null;
  preview_json: string | null;
  preview_hash: string | null;
  idempotency_key: string;
  approval_modality: string | null;
  attempt_count: number;
  commit_observed_at: number | null;
  receipt_json: string | null;
  receipt_hash: string | null;
  result_json: string | null;
  result_hash: string | null;
  outcome_category: string | null;
  error_category: string | null;
  state_version: number;
  created_at: number;
  updated_at: number;
  deadline_at: number;
  terminal_at: number | null;
};

type JournalEventRow = {
  transaction_id: string;
  sequence: number;
  previous_state: string | null;
  state: string;
  kind: string;
  occurred_at: number;
  payload_json: string;
  payload_hash: string;
};

type OutboxRow = {
  outbox_id: string;
  transaction_id: string;
  kind: string;
  state: string;
  payload_hash: string;
  available_at: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  attempts: number;
  created_at: number;
  updated_at: number;
};

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ACTION_ID = /^[a-z][a-z0-9_.-]{1,95}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const STATE_SET = new Set<string>(ACTION_TRANSACTION_STATES);

export class SqliteActionJournal {
  constructor(private readonly db: Database.Database) {}

  create(input: NewActionTransaction): StoredActionTransaction {
    validateNewTransaction(input);
    const existing = this.get(input.transactionId);
    if (existing) {
      if (!sameCreateIdentity(existing, input)) {
        throw new Error(
          `Conflicting action transaction ${input.transactionId}`,
        );
      }
      return existing;
    }
    const payload = {
      actionId: input.actionId,
      actionVersion: input.actionVersion,
      candidateHash: input.candidateHash,
      riskClass: input.riskClass,
      sideEffect: input.sideEffect,
    };
    const payloadJson = assertBoundedActionJson(
      payload,
      "journal event",
    );
    const insert = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO action_transactions (
            transaction_id, session_id, principal_id, source_turn_id,
            source_revision_id, generation_id, policy_snapshot_id,
            action_id, action_version, state, risk_class, side_effect,
            candidate_hash, idempotency_key, state_version,
            created_at, updated_at, deadline_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PROPOSED', ?, ?, ?, ?, 0, ?, ?, ?)`,
        )
        .run(
          input.transactionId,
          input.sessionId,
          input.principalId,
          input.sourceTurnId,
          input.sourceRevisionId,
          input.generationId,
          input.policySnapshotId,
          input.actionId,
          input.actionVersion,
          input.riskClass,
          input.sideEffect,
          input.candidateHash,
          input.idempotencyKey,
          input.createdAt,
          input.createdAt,
          input.deadlineAt,
        );
      this.insertEvent({
        transactionId: input.transactionId,
        sequence: 0,
        previousState: null,
        state: "PROPOSED",
        kind: "action.proposed",
        occurredAt: input.createdAt,
        payloadJson,
        payloadHash: hashActionValue(payload),
      });
    });
    try {
      insert();
    } catch (error) {
      if (
        String(error).includes(
          "action_transactions.idempotency_key",
        )
      ) {
        throw new Error(
          "Action idempotency key already belongs to another transaction",
        );
      }
      throw error;
    }
    return this.require(input.transactionId);
  }

  get(transactionId: string): StoredActionTransaction | null {
    assertId(transactionId, "transactionId");
    const row = this.db
      .prepare(
        "SELECT * FROM action_transactions WHERE transaction_id = ?",
      )
      .get(transactionId) as TransactionRow | undefined;
    return row ? mapTransaction(row) : null;
  }

  require(transactionId: string): StoredActionTransaction {
    const transaction = this.get(transactionId);
    if (!transaction) {
      throw new Error(`Unknown action transaction ${transactionId}`);
    }
    return transaction;
  }

  transition(
    input: ActionTransitionInput,
  ): StoredActionTransaction {
    validateTransitionInput(input);
    const payload = input.payload ?? {};
    const payloadJson = assertBoundedActionJson(
      payload,
      "journal event",
    );
    const payloadHash = hashActionValue(payload);
    const perform = this.db.transaction(() => {
      const current = this.require(input.transactionId);
      if (current.state === input.nextState) {
        const last = this.lastEvent(input.transactionId);
        if (
          last &&
          last.kind === input.kind &&
          last.payloadHash === payloadHash
        ) {
          return current;
        }
      }
      if (current.state !== input.expectedState) {
        throw new ActionJournalConflictError(
          input.transactionId,
          input.expectedState,
          current.state,
        );
      }
      if (input.occurredAt < current.updatedAt) {
        throw new Error(
          "Action journal transition time cannot regress",
        );
      }
      assertActionTransition(current.state, input.nextState);
      const next = applyPatch(
        current,
        input.nextState,
        input.patch ?? {},
        input.occurredAt,
      );
      validateStateRequirements(next);
      const updated = this.db
        .prepare(
          `UPDATE action_transactions SET
            state = ?, argument_json = ?, argument_hash = ?,
            resolved_json = ?, resolved_hash = ?,
            preview_json = ?, preview_hash = ?,
            approval_modality = ?, attempt_count = ?,
            commit_observed_at = ?, receipt_json = ?, receipt_hash = ?,
            result_json = ?, result_hash = ?, outcome_category = ?,
            error_category = ?, state_version = ?, updated_at = ?,
            terminal_at = ?
          WHERE transaction_id = ? AND state = ? AND state_version = ?`,
        )
        .run(
          next.state,
          next.argumentJson,
          next.argumentHash,
          next.resolvedJson,
          next.resolvedHash,
          next.previewJson,
          next.previewHash,
          next.approvalModality,
          next.attemptCount,
          next.commitObservedAt,
          next.receiptJson,
          next.receiptHash,
          next.resultJson,
          next.resultHash,
          next.outcomeCategory,
          next.errorCategory,
          next.stateVersion,
          next.updatedAt,
          next.terminalAt,
          next.transactionId,
          current.state,
          current.stateVersion,
        );
      if (updated.changes !== 1) {
        throw new ActionJournalConflictError(
          input.transactionId,
          input.expectedState,
          this.require(input.transactionId).state,
        );
      }
      this.insertEvent({
        transactionId: next.transactionId,
        sequence: next.stateVersion,
        previousState: current.state,
        state: next.state,
        kind: input.kind,
        occurredAt: input.occurredAt,
        payloadJson,
        payloadHash,
      });
      if (input.outbox) {
        if (
          !(
            next.state === "QUEUED" &&
            input.outbox.kind === "execute"
          ) &&
          !(
            next.state === "COMPENSATING" &&
            input.outbox.kind === "compensate"
          )
        ) {
          throw new Error(
            "Action outbox intent does not match its transition",
          );
        }
        this.insertOutbox(
          next.transactionId,
          input.outbox,
          input.occurredAt,
        );
      }
      return this.require(input.transactionId);
    });
    return perform();
  }

  events(transactionId: string): StoredActionJournalEvent[] {
    assertId(transactionId, "transactionId");
    return (
      this.db
        .prepare(
          `SELECT * FROM action_journal_events
           WHERE transaction_id = ? ORDER BY sequence`,
        )
        .all(transactionId) as JournalEventRow[]
    ).map(mapJournalEvent);
  }

  listRecoverable(limit = 100): StoredActionTransaction[] {
    const bounded = Math.max(1, Math.min(1_000, Math.floor(limit)));
    const terminal = [...TERMINAL_ACTION_STATES];
    const placeholders = terminal.map(() => "?").join(",");
    return (
      this.db
        .prepare(
          `SELECT * FROM action_transactions
           WHERE state NOT IN (${placeholders})
           ORDER BY updated_at, transaction_id
           LIMIT ?`,
        )
        .all(...terminal, bounded) as TransactionRow[]
    ).map(mapTransaction);
  }

  claimReadyOutbox(
    owner: string,
    now: number,
    leaseMs = 30_000,
    acceptedKinds?: readonly StoredActionOutbox["kind"][],
  ): StoredActionOutbox | null {
    assertId(owner, "outbox owner");
    assertEpoch(now, "now");
    const duration = Math.max(
      1_000,
      Math.min(120_000, Math.floor(leaseMs)),
    );
    const kinds = acceptedKinds
      ? [...new Set(acceptedKinds)]
      : undefined;
    if (
      kinds &&
      (kinds.length < 1 ||
        kinds.some(
          (kind) =>
            ![
              "execute",
              "verify",
              "reconcile",
              "compensate",
            ].includes(kind),
        ))
    ) {
      throw new Error("Invalid accepted action outbox kinds");
    }
    const kindFilter = kinds
      ? ` AND kind IN (${kinds.map(() => "?").join(",")})`
      : "";
    const claim = this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT * FROM action_outbox
           WHERE available_at <= ?
             ${kindFilter}
             AND (
               state = 'pending' OR
               (state = 'leased' AND lease_expires_at <= ?)
             )
           ORDER BY available_at, created_at, outbox_id
           LIMIT 1`,
        )
        .get(now, ...(kinds ?? []), now) as
        | OutboxRow
        | undefined;
      if (!row) return null;
      const updated = this.db
        .prepare(
          `UPDATE action_outbox
           SET state = 'leased', lease_owner = ?,
               lease_expires_at = ?, attempts = attempts + 1,
               updated_at = ?
           WHERE outbox_id = ?
             AND (
               state = 'pending' OR
               (state = 'leased' AND lease_expires_at <= ?)
             )`,
        )
        .run(owner, now + duration, now, row.outbox_id, now);
      if (updated.changes !== 1) return null;
      return this.requireOutbox(row.outbox_id);
    });
    return claim();
  }

  completeOutbox(
    outboxId: string,
    owner: string,
    now: number,
  ): StoredActionOutbox {
    assertId(outboxId, "outboxId");
    assertId(owner, "outbox owner");
    assertEpoch(now, "now");
    const updated = this.db
      .prepare(
        `UPDATE action_outbox
         SET state = 'done', lease_owner = NULL,
             lease_expires_at = NULL, updated_at = ?
         WHERE outbox_id = ? AND state = 'leased'
           AND lease_owner = ? AND lease_expires_at > ?`,
      )
      .run(now, outboxId, owner, now);
    if (updated.changes !== 1) {
      throw new Error("Action outbox lease is not active");
    }
    return this.requireOutbox(outboxId);
  }

  releaseOutbox(
    outboxId: string,
    owner: string,
    now: number,
    availableAt: number,
  ): StoredActionOutbox {
    assertId(outboxId, "outboxId");
    assertId(owner, "outbox owner");
    assertEpoch(now, "now");
    assertEpoch(availableAt, "availableAt");
    if (availableAt < now) {
      throw new Error(
        "Action outbox availability cannot precede release",
      );
    }
    const updated = this.db
      .prepare(
        `UPDATE action_outbox
         SET state = 'pending', available_at = ?,
             lease_owner = NULL, lease_expires_at = NULL,
             updated_at = ?
         WHERE outbox_id = ? AND state = 'leased'
           AND lease_owner = ? AND lease_expires_at > ?`,
      )
      .run(availableAt, now, outboxId, owner, now);
    if (updated.changes !== 1) {
      throw new Error("Action outbox lease is not active");
    }
    return this.requireOutbox(outboxId);
  }

  /**
   * Startup-only lease reset. The recovery coordinator calls this before any
   * worker is started in the new process, so an owner lost with the old
   * process cannot delay receipt verification or ambiguity classification.
   */
  prepareOutboxesForRecovery(now: number): number {
    assertEpoch(now, "now");
    return this.db
      .prepare(
        `UPDATE action_outbox
         SET state = 'pending', available_at = ?,
             lease_owner = NULL, lease_expires_at = NULL,
             updated_at = ?
         WHERE state != 'done'`,
      )
      .run(now, now).changes;
  }

  getOutbox(outboxId: string): StoredActionOutbox | null {
    assertId(outboxId, "outboxId");
    const row = this.db
      .prepare("SELECT * FROM action_outbox WHERE outbox_id = ?")
      .get(outboxId) as OutboxRow | undefined;
    return row ? mapOutbox(row) : null;
  }

  private requireOutbox(outboxId: string): StoredActionOutbox {
    const row = this.getOutbox(outboxId);
    if (!row) throw new Error(`Unknown action outbox ${outboxId}`);
    return row;
  }

  private lastEvent(
    transactionId: string,
  ): StoredActionJournalEvent | null {
    const row = this.db
      .prepare(
        `SELECT * FROM action_journal_events
         WHERE transaction_id = ?
         ORDER BY sequence DESC LIMIT 1`,
      )
      .get(transactionId) as JournalEventRow | undefined;
    return row ? mapJournalEvent(row) : null;
  }

  private insertEvent(event: StoredActionJournalEvent): void {
    this.db
      .prepare(
        `INSERT INTO action_journal_events (
          transaction_id, sequence, previous_state, state, kind,
          occurred_at, payload_json, payload_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.transactionId,
        event.sequence,
        event.previousState,
        event.state,
        event.kind,
        event.occurredAt,
        event.payloadJson,
        event.payloadHash,
      );
  }

  private insertOutbox(
    transactionId: string,
    outbox: ActionOutboxIntent,
    now: number,
  ): void {
    assertId(outbox.outboxId, "outboxId");
    if (
      !["execute", "verify", "reconcile", "compensate"].includes(
        outbox.kind,
      ) ||
      !HASH.test(outbox.payloadHash)
    ) {
      throw new Error("Invalid action outbox intent");
    }
    assertEpoch(outbox.availableAt, "outbox availableAt");
    this.db
      .prepare(
        `INSERT INTO action_outbox (
          outbox_id, transaction_id, kind, state, payload_hash,
          available_at, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, 'pending', ?, ?, 0, ?, ?)`,
      )
      .run(
        outbox.outboxId,
        transactionId,
        outbox.kind,
        outbox.payloadHash,
        outbox.availableAt,
        now,
        now,
      );
  }
}

function applyPatch(
  current: StoredActionTransaction,
  state: ActionTransactionState,
  patch: ActionTransitionPatch,
  occurredAt: number,
): StoredActionTransaction {
  const next: StoredActionTransaction = {
    ...current,
    state,
    argumentJson: patch.argumentJson ?? current.argumentJson,
    argumentHash: patch.argumentHash ?? current.argumentHash,
    resolvedJson: patch.resolvedJson ?? current.resolvedJson,
    resolvedHash: patch.resolvedHash ?? current.resolvedHash,
    previewJson: patch.previewJson ?? current.previewJson,
    previewHash: patch.previewHash ?? current.previewHash,
    approvalModality:
      patch.approvalModality ?? current.approvalModality,
    attemptCount: patch.attemptCount ?? current.attemptCount,
    commitObservedAt:
      patch.commitObservedAt ?? current.commitObservedAt,
    receiptJson: patch.receiptJson ?? current.receiptJson,
    receiptHash: patch.receiptHash ?? current.receiptHash,
    resultJson: patch.resultJson ?? current.resultJson,
    resultHash: patch.resultHash ?? current.resultHash,
    outcomeCategory:
      patch.outcomeCategory ?? current.outcomeCategory,
    errorCategory: patch.errorCategory ?? current.errorCategory,
    stateVersion: current.stateVersion + 1,
    updatedAt: occurredAt,
    terminalAt: TERMINAL_ACTION_STATES.has(state)
      ? occurredAt
      : null,
  };
  validateJsonHashPair(next.argumentJson, next.argumentHash, "argument");
  validateJsonHashPair(next.resolvedJson, next.resolvedHash, "resolved");
  validateJsonHashPair(next.previewJson, next.previewHash, "preview");
  validateJsonHashPair(next.receiptJson, next.receiptHash, "receipt");
  validateJsonHashPair(next.resultJson, next.resultHash, "result");
  return next;
}

function validateStateRequirements(
  transaction: StoredActionTransaction,
): void {
  const state = transaction.state;
  if (
    state !== "PROPOSED" &&
    state !== "REJECTED" &&
    state !== "EXPIRED" &&
    (!transaction.argumentJson || !transaction.argumentHash)
  ) {
    throw new Error(`${state} requires normalized arguments`);
  }
  if (
    [
      "RESOLVED",
      "AUTHORIZED",
      "APPROVAL_REQUIRED",
      "APPROVED",
      "QUEUED",
      "EXECUTING",
      "COMMIT_OBSERVED",
      "VERIFYING",
      "VERIFIED",
      "UNKNOWN",
      "COMPENSATING",
      "COMPENSATED",
      "COMPENSATION_FAILED",
    ].includes(state) &&
    (!transaction.resolvedJson ||
      !transaction.resolvedHash ||
      !transaction.previewJson ||
      !transaction.previewHash)
  ) {
    throw new Error(`${state} requires resolution and preview`);
  }
  if (
    state === "APPROVAL_REQUIRED" &&
    !transaction.approvalModality
  ) {
    throw new Error("APPROVAL_REQUIRED requires approval modality");
  }
  if (
    state === "COMMIT_OBSERVED" &&
    transaction.commitObservedAt === null
  ) {
    throw new Error("COMMIT_OBSERVED requires commit timestamp");
  }
  if (
    state === "VERIFIED" &&
    (!transaction.resultJson ||
      !transaction.resultHash ||
      !transaction.outcomeCategory)
  ) {
    throw new Error("VERIFIED requires result and outcome");
  }
  if (
    (state === "FAILED_FINAL" || state === "UNKNOWN") &&
    !transaction.outcomeCategory
  ) {
    throw new Error(`${state} requires outcome category`);
  }
}

function validateTransitionInput(input: ActionTransitionInput): void {
  assertId(input.transactionId, "transactionId");
  if (
    !STATE_SET.has(input.expectedState) ||
    !STATE_SET.has(input.nextState) ||
    typeof input.kind !== "string" ||
    !/^[a-z][a-z0-9_.-]{1,95}$/.test(input.kind)
  ) {
    throw new Error("Invalid action transition input");
  }
  assertEpoch(input.occurredAt, "occurredAt");
}

function validateNewTransaction(input: NewActionTransaction): void {
  if (!input) throw new Error("Action transaction is required");
  assertId(input.transactionId, "transactionId");
  assertId(input.sessionId, "sessionId");
  assertId(input.principalId, "principalId");
  assertId(input.sourceTurnId, "sourceTurnId");
  assertId(input.sourceRevisionId, "sourceRevisionId");
  assertId(input.policySnapshotId, "policySnapshotId");
  assertId(input.idempotencyKey, "idempotencyKey");
  if (
    !ACTION_ID.test(input.actionId) ||
    !VERSION.test(input.actionVersion) ||
    !Number.isSafeInteger(input.generationId) ||
    input.generationId < 0 ||
    ![
      "local_read",
      "private_read",
      "reversible_write",
      "high_impact",
      "prohibited",
    ].includes(input.riskClass) ||
    !["none", "reversible", "irreversible"].includes(
      input.sideEffect,
    ) ||
    !HASH.test(input.candidateHash)
  ) {
    throw new Error("Invalid action transaction identity");
  }
  assertEpoch(input.createdAt, "createdAt");
  assertEpoch(input.deadlineAt, "deadlineAt");
  if (input.deadlineAt <= input.createdAt) {
    throw new Error("Action deadline must be after creation");
  }
}

function sameCreateIdentity(
  stored: StoredActionTransaction,
  input: NewActionTransaction,
): boolean {
  return (
    stored.sessionId === input.sessionId &&
    stored.principalId === input.principalId &&
    stored.sourceTurnId === input.sourceTurnId &&
    stored.sourceRevisionId === input.sourceRevisionId &&
    stored.generationId === input.generationId &&
    stored.policySnapshotId === input.policySnapshotId &&
    stored.actionId === input.actionId &&
    stored.actionVersion === input.actionVersion &&
    stored.riskClass === input.riskClass &&
    stored.sideEffect === input.sideEffect &&
    stored.candidateHash === input.candidateHash &&
    stored.idempotencyKey === input.idempotencyKey &&
    stored.createdAt === input.createdAt &&
    stored.deadlineAt === input.deadlineAt
  );
}

function mapTransaction(row: TransactionRow): StoredActionTransaction {
  const state = readState(row.state);
  const riskClass = readRisk(row.risk_class);
  const sideEffect = readSideEffect(row.side_effect);
  const approvalModality =
    row.approval_modality === null
      ? null
      : readApprovalModality(row.approval_modality);
  const mapped: StoredActionTransaction = {
    transactionId: row.transaction_id,
    sessionId: row.session_id,
    principalId: row.principal_id,
    sourceTurnId: row.source_turn_id,
    sourceRevisionId: row.source_revision_id,
    generationId: row.generation_id,
    policySnapshotId: row.policy_snapshot_id,
    actionId: row.action_id,
    actionVersion: row.action_version,
    state,
    riskClass,
    sideEffect,
    candidateHash: row.candidate_hash,
    argumentJson: row.argument_json,
    argumentHash: row.argument_hash,
    resolvedJson: row.resolved_json,
    resolvedHash: row.resolved_hash,
    previewJson: row.preview_json,
    previewHash: row.preview_hash,
    idempotencyKey: row.idempotency_key,
    approvalModality,
    attemptCount: row.attempt_count,
    commitObservedAt: row.commit_observed_at,
    receiptJson: row.receipt_json,
    receiptHash: row.receipt_hash,
    resultJson: row.result_json,
    resultHash: row.result_hash,
    outcomeCategory: row.outcome_category,
    errorCategory: row.error_category,
    stateVersion: row.state_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deadlineAt: row.deadline_at,
    terminalAt: row.terminal_at,
  };
  validateNewTransaction(mapped);
  validateJsonHashPair(mapped.argumentJson, mapped.argumentHash, "argument");
  validateJsonHashPair(mapped.resolvedJson, mapped.resolvedHash, "resolved");
  validateJsonHashPair(mapped.previewJson, mapped.previewHash, "preview");
  validateJsonHashPair(mapped.receiptJson, mapped.receiptHash, "receipt");
  validateJsonHashPair(mapped.resultJson, mapped.resultHash, "result");
  if (
    !Number.isSafeInteger(mapped.stateVersion) ||
    mapped.stateVersion < 0 ||
    !Number.isSafeInteger(mapped.attemptCount) ||
    mapped.attemptCount < 0
  ) {
    throw new ActionJournalIntegrityError(
      "Invalid action transaction counters",
    );
  }
  return mapped;
}

function mapJournalEvent(
  row: JournalEventRow,
): StoredActionJournalEvent {
  const event: StoredActionJournalEvent = {
    transactionId: row.transaction_id,
    sequence: row.sequence,
    previousState:
      row.previous_state === null
        ? null
        : readState(row.previous_state),
    state: readState(row.state),
    kind: row.kind,
    occurredAt: row.occurred_at,
    payloadJson: row.payload_json,
    payloadHash: row.payload_hash,
  };
  if (
    hashJsonString(event.payloadJson) !== event.payloadHash ||
    event.sequence < 0
  ) {
    throw new ActionJournalIntegrityError(
      `Action event integrity mismatch ${event.transactionId}:${event.sequence}`,
    );
  }
  return event;
}

function mapOutbox(row: OutboxRow): StoredActionOutbox {
  if (
    !["execute", "verify", "reconcile", "compensate"].includes(
      row.kind,
    ) ||
    !["pending", "leased", "done"].includes(row.state) ||
    !HASH.test(row.payload_hash)
  ) {
    throw new ActionJournalIntegrityError("Invalid action outbox row");
  }
  return {
    outboxId: row.outbox_id,
    transactionId: row.transaction_id,
    kind: row.kind as StoredActionOutbox["kind"],
    state: row.state as StoredActionOutbox["state"],
    payloadHash: row.payload_hash,
    availableAt: row.available_at,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateJsonHashPair(
  json: string | null,
  hash: string | null,
  label: string,
): void {
  if (json === null && hash === null) return;
  if (
    json === null ||
    hash === null ||
    !HASH.test(hash) ||
    hashJsonString(json) !== hash
  ) {
    throw new ActionJournalIntegrityError(
      `Action ${label} JSON/hash mismatch`,
    );
  }
}

function hashJsonString(json: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new ActionJournalIntegrityError(
      "Action journal contains invalid JSON",
    );
  }
  const canonical = canonicalActionJson(parsed);
  if (canonical !== json) {
    throw new ActionJournalIntegrityError(
      "Action journal JSON is not canonical",
    );
  }
  return hashActionValue(parsed);
}

function readState(value: string): ActionTransactionState {
  if (!STATE_SET.has(value)) {
    throw new ActionJournalIntegrityError(
      `Invalid action state ${value}`,
    );
  }
  return value as ActionTransactionState;
}

function readRisk(value: string): ActionRiskClass {
  if (
    ![
      "local_read",
      "private_read",
      "reversible_write",
      "high_impact",
      "prohibited",
    ].includes(value)
  ) {
    throw new ActionJournalIntegrityError(
      `Invalid action risk ${value}`,
    );
  }
  return value as ActionRiskClass;
}

function readSideEffect(value: string): ActionSideEffect {
  if (!["none", "reversible", "irreversible"].includes(value)) {
    throw new ActionJournalIntegrityError(
      `Invalid action side effect ${value}`,
    );
  }
  return value as ActionSideEffect;
}

function readApprovalModality(
  value: string,
): ActionApprovalModality {
  if (value !== "voice" && value !== "visual") {
    throw new ActionJournalIntegrityError(
      `Invalid action approval modality ${value}`,
    );
  }
  return value;
}

function assertId(value: string, field: string): void {
  if (typeof value !== "string" || !ID.test(value)) {
    throw new Error(`Invalid action ${field}`);
  }
}

function assertEpoch(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid action ${field}`);
  }
}
