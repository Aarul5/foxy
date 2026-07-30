import type {
  ActionExecutionReceipt,
  ResolvedAction,
  StoredActionTransaction,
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
import { hashActionValue } from "./schema";

export interface ActionCompensatorOptions {
  ownerId: string;
  now?: () => number;
  idFactory?: (transaction: StoredActionTransaction) => string;
  outboxLeaseMs?: number;
  lockRetryMs?: number;
  compensationTimeoutMs?: number;
  onState?: (transaction: StoredActionTransaction) => void;
}

/**
 * Explicit, durable undo worker for exact reversible descriptors. Requesting
 * compensation and creating its outbox happen in one SQLite transaction.
 * A process loss while COMPENSATING is never auto-retried: startup recovery
 * leaves the action for deliberate reconciliation because the undo may have
 * crossed its own commit boundary.
 */
export class ActionCompensator {
  private readonly now: () => number;
  private readonly idFactory: (
    transaction: StoredActionTransaction,
  ) => string;
  private readonly outboxLeaseMs: number;
  private readonly lockRetryMs: number;
  private readonly compensationTimeoutMs: number;

  constructor(
    private readonly registry: ActionRegistry,
    private readonly journal: SqliteActionJournal,
    private readonly locks: ActionResourceLockManager,
    private readonly options: ActionCompensatorOptions,
  ) {
    if (
      !options ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(
        options.ownerId,
      )
    ) {
      throw new Error("Invalid action compensator owner");
    }
    this.now = options.now ?? Date.now;
    this.idFactory =
      options.idFactory ??
      ((transaction) =>
        `compensate-${hashActionValue(
          transaction.transactionId,
        ).slice(0, 40)}`);
    this.outboxLeaseMs = boundedDuration(
      options.outboxLeaseMs,
      60_000,
      1_000,
      120_000,
    );
    this.lockRetryMs = boundedDuration(
      options.lockRetryMs,
      250,
      50,
      5_000,
    );
    this.compensationTimeoutMs = boundedDuration(
      options.compensationTimeoutMs,
      30_000,
      100,
      300_000,
    );
    if (
      this.outboxLeaseMs <=
      this.compensationTimeoutMs
    ) {
      throw new Error(
        "Compensation outbox lease must exceed its timeout",
      );
    }
  }

  request(
    transactionId: string,
    reason = "explicit_user_undo",
  ): StoredActionTransaction {
    const transaction = this.journal.require(transactionId);
    if (transaction.state === "COMPENSATING") {
      return transaction;
    }
    if (
      transaction.state === "COMPENSATED" ||
      transaction.state === "COMPENSATION_FAILED"
    ) {
      return transaction;
    }
    if (
      transaction.state !== "VERIFIED" &&
      transaction.state !== "UNKNOWN"
    ) {
      throw new Error(
        "Action is not eligible for compensation",
      );
    }
    const descriptor = this.registry.get(
      transaction.actionId,
      transaction.actionVersion,
    );
    if (
      transaction.sideEffect !== "reversible" ||
      !descriptor?.compensate ||
      !transaction.receiptHash ||
      !transaction.resolvedHash
    ) {
      throw new Error(
        "Action has no durable compensation contract",
      );
    }
    const outboxId = this.idFactory(transaction);
    const payloadHash = compensationOutboxHash(transaction);
    const occurredAt = Math.max(
      this.now(),
      transaction.updatedAt,
    );
    const next = this.journal.transition({
      transactionId,
      expectedState: transaction.state,
      nextState: "COMPENSATING",
      kind: "action.compensation_requested",
      occurredAt,
      payload: {
        reason: safeReason(reason),
        outboxId,
        payloadHash,
      },
      outbox: {
        outboxId,
        kind: "compensate",
        payloadHash,
        availableAt: occurredAt,
      },
    });
    this.options.onState?.(next);
    return next;
  }

  async runOnce(): Promise<StoredActionTransaction | null> {
    const outbox = this.journal.claimReadyOutbox(
      this.options.ownerId,
      this.now(),
      this.outboxLeaseMs,
      ["compensate"],
    );
    if (!outbox) return null;
    return this.process(outbox);
  }

  private async process(
    outbox: StoredActionOutbox,
  ): Promise<StoredActionTransaction> {
    let transaction = this.journal.require(
      outbox.transactionId,
    );
    if (transaction.state !== "COMPENSATING") {
      this.completeOutbox(outbox);
      return transaction;
    }
    if (
      outbox.payloadHash !==
      compensationOutboxHash(transaction)
    ) {
      return this.unknown(
        transaction,
        outbox,
        "compensation_outbox_integrity_mismatch",
      );
    }
    const descriptor = this.registry.get(
      transaction.actionId,
      transaction.actionVersion,
    );
    if (!descriptor?.compensate) {
      return this.unknown(
        transaction,
        outbox,
        "compensation_descriptor_unavailable",
      );
    }
    let receipt: ActionExecutionReceipt;
    let resolved: ResolvedAction;
    try {
      receipt = parseReceipt(transaction);
      resolved = parseResolved(transaction);
    } catch {
      return this.unknown(
        transaction,
        outbox,
        "compensation_evidence_invalid",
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
      return this.unknown(
        transaction,
        outbox,
        "compensation_resource_lock_failed",
      );
    }

    const abort = new AbortController();
    const deadlineAt =
      this.now() + this.compensationTimeoutMs;
    const timer = setTimeout(
      () => abort.abort("compensation_deadline"),
      this.compensationTimeoutMs,
    );
    try {
      const result = await descriptor.compensate(receipt, {
        signal: abort.signal,
        deadlineAt,
        idempotencyKey:
          `undo-${hashActionValue(
            transaction.idempotencyKey,
          ).slice(0, 48)}`,
        markCommitObserved: async () => {},
      });
      if (result.status === "compensated") {
        transaction = this.journal.transition({
          transactionId: transaction.transactionId,
          expectedState: "COMPENSATING",
          nextState: "COMPENSATED",
          kind: "action.compensated",
          occurredAt: Math.max(
            this.now(),
            transaction.updatedAt,
          ),
          payload: {
            outcomeCategory: result.outcomeCategory,
            ...(result.evidenceRef
              ? { evidenceRef: result.evidenceRef }
              : {}),
          },
          patch: {
            outcomeCategory: result.outcomeCategory,
          },
        });
      } else if (result.status === "failed_final") {
        transaction = this.journal.transition({
          transactionId: transaction.transactionId,
          expectedState: "COMPENSATING",
          nextState: "COMPENSATION_FAILED",
          kind: "action.compensation_failed",
          occurredAt: Math.max(
            this.now(),
            transaction.updatedAt,
          ),
          payload: {
            outcomeCategory: result.outcomeCategory,
          },
          patch: {
            outcomeCategory: result.outcomeCategory,
            errorCategory: result.outcomeCategory,
          },
        });
      } else {
        transaction = this.journal.transition({
          transactionId: transaction.transactionId,
          expectedState: "COMPENSATING",
          nextState: "UNKNOWN",
          kind: "action.compensation_unknown",
          occurredAt: Math.max(
            this.now(),
            transaction.updatedAt,
          ),
          payload: {
            outcomeCategory: result.outcomeCategory,
          },
          patch: {
            outcomeCategory: result.outcomeCategory,
            errorCategory: "reconciliation_required",
          },
        });
      }
      this.completeOutbox(outbox);
      this.options.onState?.(transaction);
      return transaction;
    } catch (error) {
      return this.unknown(
        transaction,
        outbox,
        error instanceof Error
          ? error.name
          : "compensation_worker_error",
      );
    } finally {
      clearTimeout(timer);
      this.locks.release(lease);
    }
  }

  private unknown(
    transaction: StoredActionTransaction,
    outbox: StoredActionOutbox,
    category: string,
  ): StoredActionTransaction {
    const normalized = safeCategory(category);
    const next = this.journal.transition({
      transactionId: transaction.transactionId,
      expectedState: "COMPENSATING",
      nextState: "UNKNOWN",
      kind: "action.compensation_unknown",
      occurredAt: Math.max(
        this.now(),
        transaction.updatedAt,
      ),
      payload: { outcomeCategory: normalized },
      patch: {
        outcomeCategory: normalized,
        errorCategory: "reconciliation_required",
      },
    });
    this.completeOutbox(outbox);
    this.options.onState?.(next);
    return next;
  }

  private completeOutbox(outbox: StoredActionOutbox): void {
    const current = this.journal.getOutbox(outbox.outboxId);
    if (
      current?.state === "leased" &&
      current.leaseOwner === this.options.ownerId
    ) {
      this.journal.completeOutbox(
        current.outboxId,
        this.options.ownerId,
        this.now(),
      );
    }
  }
}

export function compensationOutboxHash(
  transaction: StoredActionTransaction,
): string {
  return hashActionValue({
    transactionId: transaction.transactionId,
    actionId: transaction.actionId,
    actionVersion: transaction.actionVersion,
    resolvedHash: transaction.resolvedHash,
    receiptHash: transaction.receiptHash,
  });
}

function parseReceipt(
  transaction: StoredActionTransaction,
): ActionExecutionReceipt {
  if (!transaction.receiptJson || !transaction.receiptHash) {
    throw new Error("Action compensation receipt is missing");
  }
  const receipt = JSON.parse(
    transaction.receiptJson,
  ) as ActionExecutionReceipt;
  if (
    hashActionValue(receipt) !== transaction.receiptHash ||
    receipt.idempotencyKey !== transaction.idempotencyKey ||
    !receipt.commitObserved
  ) {
    throw new Error("Action compensation receipt is invalid");
  }
  return receipt;
}

function parseResolved(
  transaction: StoredActionTransaction,
): ResolvedAction {
  if (!transaction.resolvedJson || !transaction.resolvedHash) {
    throw new Error("Action compensation resolution is missing");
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
    throw new Error("Action compensation resolution is invalid");
  }
  return resolved;
}

function boundedDuration(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < minimum ||
    resolved > maximum
  ) {
    throw new Error("Invalid action compensator duration");
  }
  return resolved;
}

function safeReason(value: string): string {
  return String(value)
    .replace(/[^A-Za-z0-9._:-]/g, "_")
    .slice(0, 128) || "explicit_user_undo";
}

function safeCategory(value: string): string {
  return String(value)
    .replace(/[^A-Za-z0-9._:-]/g, "_")
    .slice(0, 128) || "compensation_unknown";
}
