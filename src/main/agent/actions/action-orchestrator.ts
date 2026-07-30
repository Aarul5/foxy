import type {
  ActionAdjudicationContext,
  ActionCandidate,
  ActionDescriptor,
  ActionPreview,
  ResolvedAction,
  StoredActionTransaction,
} from "./contracts";
import { ActionAdjudicator } from "./adjudicator";
import {
  PersistentActionAuthorization,
  type ActionApprovalToken,
} from "./authorization";
import {
  SqliteActionJournal,
  type ActionOutboxIntent,
} from "./journal";
import { normalizeResourceKeys } from "./locks";
import {
  assertBoundedActionJson,
  canonicalActionJson,
  hashActionValue,
  validateActionPreview,
} from "./schema";

export type ActionPlanResult =
  | {
      kind: "denied";
      reason: string;
      detail: string;
    }
  | {
      kind: "queued";
      transaction: StoredActionTransaction;
    }
  | {
      kind: "approval_required";
      transaction: StoredActionTransaction;
      approvalToken: ActionApprovalToken;
      preview: ActionPreview;
    };

export interface ActionOrchestratorOptions {
  now?: () => number;
  transactionIdFactory?: (candidateHash: string) => string;
  outboxIdFactory?: (candidateHash: string) => string;
}

/**
 * Durable planning/authorization front half. W10 deliberately stops at a
 * queued outbox record; it does not poll the outbox or execute descriptors.
 * W11 adds the first bounded worker/descriptor.
 */
export class ActionOrchestrator {
  private readonly now: () => number;
  private readonly transactionIdFactory: (
    candidateHash: string,
  ) => string;
  private readonly outboxIdFactory: (
    candidateHash: string,
  ) => string;
  private readonly chains = new Map<
    string,
    Promise<ActionPlanResult>
  >();

  constructor(
    private readonly adjudicator: ActionAdjudicator,
    private readonly journal: SqliteActionJournal,
    private readonly authorization: PersistentActionAuthorization,
    options: ActionOrchestratorOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.transactionIdFactory =
      options.transactionIdFactory ??
      ((hash) => `action-${hash.slice(0, 32)}`);
    this.outboxIdFactory =
      options.outboxIdFactory ??
      ((hash) => `outbox-${hash.slice(0, 32)}`);
  }

  plan(
    candidate: ActionCandidate,
    context: ActionAdjudicationContext,
  ): Promise<ActionPlanResult> {
    const decision = this.adjudicator.adjudicate(
      candidate,
      context,
    );
    if (decision.kind === "denied") {
      return Promise.resolve({
        kind: "denied",
        reason: decision.reason,
        detail: decision.detail,
      });
    }
    const transactionId = this.transactionIdFactory(
      decision.candidateHash,
    );
    const prior =
      this.chains.get(transactionId) ?? Promise.resolve(undefined);
    const operation = prior.then(() =>
      this.planAccepted(
        transactionId,
        candidate,
        context,
        decision.descriptor,
        decision.normalizedArguments,
        decision.argumentHash,
        decision.candidateHash,
        decision.approval,
      ),
    );
    const tracked = operation.finally(() => {
        if (this.chains.get(transactionId) === tracked) {
          this.chains.delete(transactionId);
        }
      });
    this.chains.set(transactionId, tracked);
    return tracked;
  }

  private async planAccepted(
    transactionId: string,
    candidate: ActionCandidate,
    context: ActionAdjudicationContext,
    descriptor: ActionDescriptor,
    normalizedArguments: Record<string, unknown>,
    argumentHash: string,
    candidateHash: string,
    approval: "none" | "voice" | "visual",
  ): Promise<ActionPlanResult> {
    const existing = this.journal.get(transactionId);
    if (existing) {
      return this.resultFromExisting(existing);
    }
    const createdAt = this.now();
    const deadlineAt = Math.min(
      context.policySnapshot.expiresAt,
      createdAt + descriptor.timeoutMs,
      createdAt +
        Math.max(
          100,
          context.policySnapshot.budget.maxElapsedMs -
            context.elapsedMs,
        ),
    );
    let transaction = this.journal.create({
      transactionId,
      sessionId: candidate.sessionId,
      principalId: candidate.principalId,
      sourceTurnId: candidate.sourceTurnId,
      sourceRevisionId: candidate.sourceRevisionId,
      generationId: candidate.generationId,
      policySnapshotId:
        context.policySnapshot.snapshotId,
      actionId: candidate.actionId,
      actionVersion: candidate.version,
      riskClass: descriptor.risk,
      sideEffect: descriptor.sideEffect,
      candidateHash,
      idempotencyKey: `idem-${candidateHash}`,
      createdAt,
      deadlineAt,
    });
    const argumentJson = assertBoundedActionJson(
      normalizedArguments,
      "arguments",
    );
    transaction = this.journal.transition({
      transactionId,
      expectedState: "PROPOSED",
      nextState: "VALIDATED",
      kind: "action.validated",
      occurredAt: this.now(),
      payload: { argumentHash },
      patch: { argumentJson, argumentHash },
    });

    let resolved: ResolvedAction;
    let preview: ActionPreview;
    try {
      resolved = await descriptor.resolve(
        normalizedArguments,
        {
          principalId: context.principalId,
          sessionId: context.sessionId,
          sourceTurnId: context.activeTurnId,
          generationId: context.generationId,
          policySnapshot: context.policySnapshot,
        },
      );
      validateResolvedAction(resolved);
      preview = validateActionPreview(
        descriptor.preview(resolved),
      );
    } catch (error) {
      this.journal.transition({
        transactionId,
        expectedState: "VALIDATED",
        nextState: "REJECTED",
        kind: "action.denied",
        occurredAt: this.now(),
        payload: { reason: "resolution_failed" },
        patch: {
          errorCategory:
            error instanceof Error
              ? error.name.slice(0, 128)
              : "unknown_resolution_error",
        },
      });
      return {
        kind: "denied",
        reason: "resolution_failed",
        detail: "Action resolution or preview failed",
      };
    }

    const resolvedJson = assertBoundedActionJson(
      resolved,
      "resolution",
    );
    const resolvedHash = hashActionValue(resolved);
    const previewJson = assertBoundedActionJson(
      preview,
      "preview",
    );
    const previewHash = hashActionValue(preview);
    transaction = this.journal.transition({
      transactionId,
      expectedState: "VALIDATED",
      nextState: "RESOLVED",
      kind: "action.resolved",
      occurredAt: this.now(),
      payload: {
        resolvedHash,
        previewHash,
        resourceKeys: normalizeResourceKeys(resolved.resources),
      },
      patch: {
        resolvedJson,
        resolvedHash,
        previewJson,
        previewHash,
      },
    });
    transaction = this.journal.transition({
      transactionId,
      expectedState: "RESOLVED",
      nextState: "AUTHORIZED",
      kind: "action.authorized",
      occurredAt: this.now(),
      payload: {
        policySnapshotId:
          context.policySnapshot.snapshotId,
        approval,
      },
    });
    if (approval !== "none") {
      transaction = this.journal.transition({
        transactionId,
        expectedState: "AUTHORIZED",
        nextState: "APPROVAL_REQUIRED",
        kind: "action.approval_requested",
        occurredAt: this.now(),
        payload: { modality: approval, previewHash },
        patch: { approvalModality: approval },
      });
      const approvalToken = this.authorization.create(
        transactionId,
        {
          principalId: context.principalId,
          sessionId: context.sessionId,
          sourceTurnId: context.activeTurnId,
          generationId: context.generationId,
          policySnapshotId:
            context.policySnapshot.snapshotId,
        },
      );
      return {
        kind: "approval_required",
        transaction,
        approvalToken,
        preview,
      };
    }
    const outbox = executionOutbox(
      transaction,
      this.outboxIdFactory(candidateHash),
      this.now(),
    );
    transaction = this.journal.transition({
      transactionId,
      expectedState: "AUTHORIZED",
      nextState: "QUEUED",
      kind: "action.execution_requested",
      occurredAt: this.now(),
      payload: {
        outboxId: outbox.outboxId,
        payloadHash: outbox.payloadHash,
      },
      outbox,
    });
    return { kind: "queued", transaction };
  }

  private resultFromExisting(
    transaction: StoredActionTransaction,
  ): ActionPlanResult {
    if (transaction.state === "APPROVAL_REQUIRED") {
      const preview = JSON.parse(
        transaction.previewJson!,
      ) as ActionPreview;
      const token = this.authorization.create(
        transaction.transactionId,
        {
          principalId: transaction.principalId,
          sessionId: transaction.sessionId,
          sourceTurnId: transaction.sourceTurnId,
          generationId: transaction.generationId,
          policySnapshotId: transaction.policySnapshotId,
        },
      );
      return {
        kind: "approval_required",
        transaction,
        approvalToken: token,
        preview,
      };
    }
    if (
      transaction.state === "REJECTED" ||
      transaction.state === "EXPIRED" ||
      transaction.state === "FAILED_FINAL"
    ) {
      return {
        kind: "denied",
        reason: transaction.state.toLowerCase(),
        detail:
          transaction.errorCategory ??
          "Existing action transaction is terminal",
      };
    }
    if (
      transaction.state === "QUEUED" ||
      transaction.state === "EXECUTING" ||
      transaction.state === "COMMIT_OBSERVED" ||
      transaction.state === "VERIFYING" ||
      transaction.state === "VERIFIED" ||
      transaction.state === "UNKNOWN"
    ) {
      return { kind: "queued", transaction };
    }
    return {
      kind: "denied",
      reason: "recovery_required",
      detail:
        "Existing action transaction requires recovery before reuse",
    };
  }
}

function executionOutbox(
  transaction: StoredActionTransaction,
  outboxId: string,
  now: number,
): ActionOutboxIntent {
  return {
    outboxId,
    kind: "execute",
    payloadHash: hashActionValue({
      transactionId: transaction.transactionId,
      actionId: transaction.actionId,
      actionVersion: transaction.actionVersion,
      resolvedHash: transaction.resolvedHash,
      idempotencyKey: transaction.idempotencyKey,
    }),
    availableAt: now,
  };
}

function validateResolvedAction(
  value: ResolvedAction,
): void {
  if (
    !value ||
    !Array.isArray(value.resources) ||
    value.resources.length < 1 ||
    value.resources.length > 64 ||
    typeof value.resolutionSummary !== "string" ||
    value.resolutionSummary.trim().length < 1 ||
    value.resolutionSummary.length > 1_000
  ) {
    throw new Error("Invalid resolved action");
  }
  normalizeResourceKeys(value.resources);
  canonicalActionJson(value);
}
