import type {
  ActionDescriptor,
  ActionExecutionReceipt,
  ResolvedAction,
  StoredActionTransaction,
  VerifiedActionResult,
} from "./contracts";
import {
  SqliteActionJournal,
  type StoredActionOutbox,
} from "./journal";
import {
  ActionResourceConflictError,
  ActionResourceLockManager,
  type ActionResourceLease,
} from "./locks";
import { ActionRegistry } from "./registry";
import {
  assertBoundedActionJson,
  hashActionValue,
  normalizeActionResult,
} from "./schema";

export interface ActionWorkerOptions {
  ownerId: string;
  now?: () => number;
  outboxLeaseMs?: number;
  lockRetryMs?: number;
  mode?: "serve" | "recovery-only";
}

/**
 * Bounded durable action worker. It executes only QUEUED records with a pinned
 * descriptor and valid outbox hash. Recovering EXECUTING/COMMIT_OBSERVED work
 * is marked UNKNOWN rather than blindly re-executed.
 */
export class ActionWorker {
  private readonly now: () => number;
  private readonly outboxLeaseMs: number;
  private readonly lockRetryMs: number;

  constructor(
    private readonly registry: ActionRegistry,
    private readonly journal: SqliteActionJournal,
    private readonly locks: ActionResourceLockManager,
    private readonly options: ActionWorkerOptions,
  ) {
    if (
      !options ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(
        options.ownerId,
      )
    ) {
      throw new Error("Invalid action worker owner");
    }
    this.now = options.now ?? Date.now;
    this.outboxLeaseMs = Math.max(
      1_000,
      Math.min(120_000, options.outboxLeaseMs ?? 30_000),
    );
    this.lockRetryMs = Math.max(
      50,
      Math.min(5_000, options.lockRetryMs ?? 250),
    );
  }

  async runOnce(): Promise<StoredActionTransaction | null> {
    const outbox = this.journal.claimReadyOutbox(
      this.options.ownerId,
      this.now(),
      this.outboxLeaseMs,
      ["execute"],
    );
    if (!outbox) return null;
    if (outbox.kind !== "execute") {
      this.journal.releaseOutbox(
        outbox.outboxId,
        this.options.ownerId,
        this.now(),
        this.now() + this.lockRetryMs,
      );
      return null;
    }
    return this.processExecution(outbox);
  }

  private async processExecution(
    outbox: StoredActionOutbox,
  ): Promise<StoredActionTransaction> {
    let transaction = this.journal.require(
      outbox.transactionId,
    );
    const expectedOutboxHash = hashActionValue({
      transactionId: transaction.transactionId,
      actionId: transaction.actionId,
      actionVersion: transaction.actionVersion,
      resolvedHash: transaction.resolvedHash,
      idempotencyKey: transaction.idempotencyKey,
    });
    if (outbox.payloadHash !== expectedOutboxHash) {
      return this.terminateForWorkerFault(
        transaction,
        outbox,
        "outbox_integrity_mismatch",
      );
    }
    if (
      transaction.state === "EXECUTING" ||
      transaction.state === "COMMIT_OBSERVED"
    ) {
      transaction = this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: transaction.state,
        nextState: "UNKNOWN",
        kind: "action.unknown",
        occurredAt: this.now(),
        payload: {
          reason: "recovered_inflight_without_terminal_receipt",
        },
        patch: {
          outcomeCategory:
            "worker_crash_inflight_outcome_unknown",
          errorCategory: "recovery_required",
        },
      });
      this.completeOutbox(outbox);
      return transaction;
    }
    const descriptor = this.registry.get(
      transaction.actionId,
      transaction.actionVersion,
    );
    if (!descriptor) {
      return this.terminateForWorkerFault(
        transaction,
        outbox,
        "descriptor_unavailable",
      );
    }
    if (transaction.state === "VERIFYING") {
      transaction = await this.resumeVerification(
        transaction,
        descriptor,
      );
      this.completeOutbox(outbox);
      return transaction;
    }
    if (transaction.state !== "QUEUED") {
      this.completeOutbox(outbox);
      return transaction;
    }
    if (this.options.mode === "recovery-only") {
      transaction = this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: "QUEUED",
        nextState: "EXPIRED",
        kind: "action.recovery_expired",
        occurredAt: this.now(),
        payload: {
          reason: "process_restarted_before_execution",
        },
        patch: {
          errorCategory: "recovery_policy_expired",
        },
      });
      this.completeOutbox(outbox);
      return transaction;
    }
    if (this.now() >= transaction.deadlineAt) {
      transaction = this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: "QUEUED",
        nextState: "EXPIRED",
        kind: "action.expired",
        occurredAt: this.now(),
        payload: { reason: "deadline_elapsed_before_execution" },
        patch: { errorCategory: "deadline_elapsed" },
      });
      this.completeOutbox(outbox);
      return transaction;
    }

    let resolved: ResolvedAction;
    try {
      resolved = parseResolved(transaction);
    } catch {
      return this.terminateForWorkerFault(
        transaction,
        outbox,
        "resolution_integrity_invalid",
      );
    }
    let lease: ActionResourceLease;
    try {
      lease = this.locks.acquire(
        transaction.transactionId,
        resolved.resources,
      );
    } catch (error) {
      if (error instanceof ActionResourceConflictError) {
        this.journal.releaseOutbox(
          outbox.outboxId,
          this.options.ownerId,
          this.now(),
          this.now() + this.lockRetryMs,
        );
        return transaction;
      }
      return this.terminateForWorkerFault(
        transaction,
        outbox,
        "resource_lock_failed",
      );
    }

    const abort = new AbortController();
    const deadlineTimer = setTimeout(
      () => abort.abort("action_deadline"),
      Math.max(0, transaction.deadlineAt - this.now()),
    );
    let commitRecorded = false;
    try {
      transaction = this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: "QUEUED",
        nextState: "EXECUTING",
        kind: "action.execution_started",
        occurredAt: this.now(),
        payload: { attempt: transaction.attemptCount + 1 },
        patch: {
          attemptCount: transaction.attemptCount + 1,
        },
      });
      const receipt = await descriptor.execute(resolved, {
        signal: abort.signal,
        deadlineAt: transaction.deadlineAt,
        idempotencyKey: transaction.idempotencyKey,
        markCommitObserved: async (evidenceRef) => {
          if (commitRecorded) return;
          const current = this.journal.require(
            transaction.transactionId,
          );
          if (current.state !== "EXECUTING") {
            throw new Error(
              "Action commit observation arrived outside execution",
            );
          }
          transaction = this.journal.transition({
            transactionId: current.transactionId,
            expectedState: "EXECUTING",
            nextState: "COMMIT_OBSERVED",
            kind: "action.commit_observed",
            occurredAt: this.now(),
            payload: {
              ...(evidenceRef ? { evidenceRef } : {}),
            },
            patch: { commitObservedAt: this.now() },
          });
          commitRecorded = true;
        },
      });
      validateReceipt(receipt, transaction);
      if (receipt.commitObserved && !commitRecorded) {
        const current = this.journal.require(
          transaction.transactionId,
        );
        if (current.state === "EXECUTING") {
          transaction = this.journal.transition({
            transactionId: current.transactionId,
            expectedState: "EXECUTING",
            nextState: "COMMIT_OBSERVED",
            kind: "action.commit_observed",
            occurredAt: this.now(),
            payload: {
              ...(receipt.evidenceRef
                ? { evidenceRef: receipt.evidenceRef }
                : {}),
            },
            patch: {
              commitObservedAt:
                receipt.committedAt ?? this.now(),
            },
          });
        }
      }
      const receiptJson = assertBoundedActionJson(
        receipt,
        "receipt",
      );
      const receiptHash = hashActionValue(receipt);
      const beforeVerify = this.journal.require(
        transaction.transactionId,
      );
      if (
        beforeVerify.state !== "EXECUTING" &&
        beforeVerify.state !== "COMMIT_OBSERVED"
      ) {
        throw new Error(
          "Action left an executable state before verification",
        );
      }
      transaction = this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: beforeVerify.state,
        nextState: "VERIFYING",
        kind: "action.verification_started",
        occurredAt: this.now(),
        payload: { receiptHash },
        patch: { receiptJson, receiptHash },
      });
      transaction = await this.finishVerification(
        transaction,
        descriptor,
        receipt,
      );
      this.completeOutbox(outbox);
      return transaction;
    } catch (error) {
      const current = this.journal.require(
        transaction.transactionId,
      );
      if (
        current.state === "EXECUTING" ||
        current.state === "COMMIT_OBSERVED" ||
        current.state === "VERIFYING"
      ) {
        transaction = this.journal.transition({
          transactionId: current.transactionId,
          expectedState: current.state,
          nextState: "UNKNOWN",
          kind: "action.unknown",
          occurredAt: this.now(),
          payload: {
            reason: "worker_error_after_execution_start",
          },
          patch: {
            outcomeCategory: "execution_outcome_unknown",
            errorCategory:
              error instanceof Error
                ? error.name.slice(0, 128)
                : "unknown_worker_error",
          },
        });
      }
      this.completeOutbox(outbox);
      return transaction;
    } finally {
      clearTimeout(deadlineTimer);
      this.locks.release(lease);
    }
  }

  private async resumeVerification(
    transaction: StoredActionTransaction,
    descriptor: ActionDescriptor,
  ): Promise<StoredActionTransaction> {
    if (!transaction.receiptJson) {
      return this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: "VERIFYING",
        nextState: "UNKNOWN",
        kind: "action.unknown",
        occurredAt: this.now(),
        payload: { reason: "missing_receipt_during_recovery" },
        patch: {
          outcomeCategory: "verification_receipt_missing",
          errorCategory: "recovery_required",
        },
      });
    }
    let receipt: ActionExecutionReceipt;
    try {
      receipt = JSON.parse(
        transaction.receiptJson,
      ) as ActionExecutionReceipt;
      validateReceipt(receipt, transaction);
    } catch {
      return this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: "VERIFYING",
        nextState: "UNKNOWN",
        kind: "action.unknown",
        occurredAt: this.now(),
        payload: {
          reason: "invalid_receipt_during_recovery",
        },
        patch: {
          outcomeCategory: "verification_receipt_invalid",
          errorCategory: "recovery_required",
        },
      });
    }
    return this.finishVerification(
      transaction,
      descriptor,
      receipt,
    );
  }

  private async finishVerification(
    transaction: StoredActionTransaction,
    descriptor: ActionDescriptor,
    receipt: ActionExecutionReceipt,
  ): Promise<StoredActionTransaction> {
    let result: VerifiedActionResult;
    try {
      result = await descriptor.verify(receipt);
    } catch (error) {
      return this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: "VERIFYING",
        nextState: "UNKNOWN",
        kind: "action.unknown",
        occurredAt: this.now(),
        payload: { reason: "verifier_threw" },
        patch: {
          outcomeCategory: "verification_outcome_unknown",
          errorCategory:
            error instanceof Error
              ? error.name.slice(0, 128)
              : "unknown_verifier_error",
        },
      });
    }
    if (result.status === "verified") {
      const normalized = normalizeActionResult(
        result.result,
        descriptor.resultSchema,
      );
      const resultJson = assertBoundedActionJson(
        normalized,
        "verified result",
      );
      const resultHash = hashActionValue(normalized);
      return this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: "VERIFYING",
        nextState: "VERIFIED",
        kind: "action.verified",
        occurredAt: this.now(),
        payload: {
          resultHash,
          outcomeCategory: result.outcomeCategory,
        },
        patch: {
          resultJson,
          resultHash,
          outcomeCategory: result.outcomeCategory,
        },
      });
    }
    if (result.status === "failed_final") {
      return this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: "VERIFYING",
        nextState: "FAILED_FINAL",
        kind: "action.failed",
        occurredAt: this.now(),
        payload: {
          outcomeCategory: result.outcomeCategory,
        },
        patch: {
          outcomeCategory: result.outcomeCategory,
          errorCategory: result.outcomeCategory,
        },
      });
    }
    return this.journal.transition({
      transactionId: transaction.transactionId,
      expectedState: "VERIFYING",
      nextState: "UNKNOWN",
      kind: "action.unknown",
      occurredAt: this.now(),
      payload: {
        outcomeCategory: result.outcomeCategory,
      },
      patch: {
        outcomeCategory: result.outcomeCategory,
        errorCategory: "reconciliation_required",
      },
    });
  }

  private terminateForWorkerFault(
    transaction: StoredActionTransaction,
    outbox: StoredActionOutbox,
    category: string,
  ): StoredActionTransaction {
    if (transaction.state === "QUEUED") {
      transaction = this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: "QUEUED",
        nextState: "FAILED_FINAL",
        kind: "action.failed",
        occurredAt: this.now(),
        payload: { outcomeCategory: category },
        patch: {
          outcomeCategory: category,
          errorCategory: category,
        },
      });
    } else if (
      transaction.state === "EXECUTING" ||
      transaction.state === "COMMIT_OBSERVED" ||
      transaction.state === "VERIFYING"
    ) {
      transaction = this.journal.transition({
        transactionId: transaction.transactionId,
        expectedState: transaction.state,
        nextState: "UNKNOWN",
        kind: "action.unknown",
        occurredAt: this.now(),
        payload: { reason: category },
        patch: {
          outcomeCategory: category,
          errorCategory: "recovery_required",
        },
      });
    }
    this.completeOutbox(outbox);
    return transaction;
  }

  private completeOutbox(outbox: StoredActionOutbox): void {
    const current = this.journal.getOutbox(outbox.outboxId);
    if (
      current?.state === "leased" &&
      current.leaseOwner === this.options.ownerId
    ) {
      this.journal.completeOutbox(
        outbox.outboxId,
        this.options.ownerId,
        this.now(),
      );
    }
  }
}

function parseResolved(
  transaction: StoredActionTransaction,
): ResolvedAction {
  if (!transaction.resolvedJson) {
    throw new Error("Action resolution is missing");
  }
  const resolved = JSON.parse(
    transaction.resolvedJson,
  ) as ResolvedAction;
  if (
    hashActionValue(resolved) !== transaction.resolvedHash ||
    !resolved ||
    !Array.isArray(resolved.resources) ||
    resolved.resources.length < 1
  ) {
    throw new Error("Action resolution is invalid");
  }
  return resolved;
}

function validateReceipt(
  receipt: ActionExecutionReceipt,
  transaction: StoredActionTransaction,
): void {
  if (
    !receipt ||
    typeof receipt.receiptId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(
      receipt.receiptId,
    ) ||
    receipt.idempotencyKey !== transaction.idempotencyKey ||
    typeof receipt.commitObserved !== "boolean" ||
    (receipt.committedAt !== undefined &&
      (!Number.isSafeInteger(receipt.committedAt) ||
        receipt.committedAt < 0)) ||
    (receipt.evidenceRef !== undefined &&
      (typeof receipt.evidenceRef !== "string" ||
        receipt.evidenceRef.length > 256))
  ) {
    throw new Error("Invalid action execution receipt");
  }
  assertBoundedActionJson(receipt, "receipt");
}
