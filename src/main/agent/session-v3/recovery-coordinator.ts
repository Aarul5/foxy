import { createHash, randomUUID } from "crypto";
import type Database from "better-sqlite3";
import {
  ActionRegistry,
} from "../actions/registry";
import {
  SqliteActionJournal,
} from "../actions/journal";
import {
  PersistentActionAuthorization,
} from "../actions/authorization";
import {
  ActionResourceLockManager,
} from "../actions/locks";
import {
  ActionWorker,
} from "../actions/action-worker";
import type {
  StoredActionTransaction,
} from "../actions/contracts";
import {
  EffectSupervisor,
} from "./effect-supervisor";
import {
  SqliteSessionEventStore,
  type StoredSession,
} from "./event-store";
import {
  SessionActor,
} from "./session-actor";
import type {
  SessionCommand,
} from "./commands";
import type {
  StoredSessionEvent,
} from "./events";
import type {
  SessionProjection,
} from "./state";

export interface VoiceV3RecoveryIssue {
  scope: "session" | "action";
  category: string;
  subjectId: string;
}

export interface VoiceV3RecoveryReport {
  startedAt: number;
  finishedAt: number;
  sessions: {
    scanned: number;
    safelyClosed: number;
    effectsSettled: number;
    failed: number;
  };
  actions: {
    scanned: number;
    approvalsInvalidated: number;
    preExecutionExpired: number;
    inflightMarkedUnknown: number;
    receiptsVerified: number;
    receiptRecoveryUnknown: number;
    outboxesRecovered: number;
    manualReview: number;
    failed: number;
  };
  issues: VoiceV3RecoveryIssue[];
}

export interface VoiceV3RecoveryCoordinatorOptions {
  db: Database.Database;
  registry?: ActionRegistry;
  now?: () => number;
  policyVersion?: string;
  maxSessions?: number;
  maxActions?: number;
  maxOutboxes?: number;
  onSessionEvent?: (
    event: StoredSessionEvent,
    state: SessionProjection,
  ) => void | Promise<void>;
  onActionState?: (transaction: StoredActionTransaction) => void;
  onIssue?: (issue: VoiceV3RecoveryIssue) => void;
}

/**
 * Exclusive startup recovery. It runs before any live V3 runtime or action
 * worker is composed. Orphan sessions are replayed, muted, and closed;
 * pre-execution actions expire; in-flight effects become explicit UNKNOWN;
 * durable verification receipts may be checked without re-executing.
 */
export class VoiceV3RecoveryCoordinator {
  private readonly now: () => number;
  private readonly policyVersion: string;
  private readonly maxSessions: number;
  private readonly maxActions: number;
  private readonly maxOutboxes: number;

  constructor(
    private readonly options: VoiceV3RecoveryCoordinatorOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.policyVersion =
      options.policyVersion ?? "foxy-v3-recovery-v1";
    this.maxSessions = boundedLimit(options.maxSessions, 100);
    this.maxActions = boundedLimit(options.maxActions, 500);
    this.maxOutboxes = boundedLimit(options.maxOutboxes, 1_000);
  }

  async recover(): Promise<VoiceV3RecoveryReport> {
    const startedAt = this.now();
    const report: VoiceV3RecoveryReport = {
      startedAt,
      finishedAt: startedAt,
      sessions: {
        scanned: 0,
        safelyClosed: 0,
        effectsSettled: 0,
        failed: 0,
      },
      actions: {
        scanned: 0,
        approvalsInvalidated: 0,
        preExecutionExpired: 0,
        inflightMarkedUnknown: 0,
        receiptsVerified: 0,
        receiptRecoveryUnknown: 0,
        outboxesRecovered: 0,
        manualReview: 0,
        failed: 0,
      },
      issues: [],
    };
    await this.recoverSessions(report);
    await this.recoverActions(report);
    report.finishedAt = Math.max(this.now(), startedAt);
    return report;
  }

  private async recoverSessions(
    report: VoiceV3RecoveryReport,
  ): Promise<void> {
    const store = new SqliteSessionEventStore(this.options.db);
    const sessions = (
      await store.listRecoverableSessions()
    ).slice(0, this.maxSessions);
    report.sessions.scanned = sessions.length;
    for (const session of sessions) {
      let supervisor: EffectSupervisor | undefined;
      let actor: SessionActor | undefined;
      try {
        const nonterminal =
          await store.listNonterminalEffects(session.id);
        report.sessions.effectsSettled += nonterminal.length;
        supervisor = new EffectSupervisor({
          store,
          runners: [],
          now: this.now,
        });
        actor = await SessionActor.recover({
          sessionId: session.id,
          policyVersion: this.policyVersion,
          policySnapshotId: session.policySnapshotId ?? undefined,
          store,
          effects: supervisor,
          effectMode: "disabled",
          now: this.now,
          publish: this.options.onSessionEvent,
        });
        await this.dispatchRecovery(actor, session);
        report.sessions.safelyClosed += 1;
      } catch (error) {
        report.sessions.failed += 1;
        this.issue(
          report,
          "session",
          errorCategory(error),
          session.id,
        );
      } finally {
        if (actor) {
          try {
            await actor.dispose();
          } catch (error) {
            this.issue(
              report,
              "session",
              `dispose_${errorCategory(error)}`,
              session.id,
            );
          }
        }
        if (supervisor) {
          try {
            await supervisor.dispose();
          } catch (error) {
            this.issue(
              report,
              "session",
              `supervisor_${errorCategory(error)}`,
              session.id,
            );
          }
        }
      }
    }
  }

  private async dispatchRecovery(
    actor: SessionActor,
    session: StoredSession,
  ): Promise<void> {
    let sequence = 0;
    const recoveryIdentity = createHash("sha256")
      .update(session.id)
      .digest("hex")
      .slice(0, 32);
    const dispatch = async (
      kind: SessionCommand["kind"],
      payload: SessionCommand["payload"],
    ) => {
      const state = actor.getSnapshot();
      const occurredAt = Math.max(
        this.now(),
        session.updatedAt,
      );
      const command = {
        schemaVersion: 3,
        commandId: `recovery-${recoveryIdentity}-${++sequence}`,
        sessionId: session.id,
        traceId: `recovery-${recoveryIdentity}`,
        policyVersion: this.policyVersion,
        actor: "recovery",
        kind,
        expectedOffset: state.lastOffset,
        monotonicMs: Math.max(
          state.lastMonotonicMs + 1,
          occurredAt,
        ),
        occurredAt,
        payload,
      } as SessionCommand;
      const result = await actor.dispatch(command);
      if (!result.accepted) {
        throw new Error(
          `recovery_command_${kind}_${result.reason ?? "rejected"}`,
        );
      }
    };
    await dispatch("session.recover", {
      reason: "process_restarted_safe_mute",
    });
    await dispatch("session.close", {
      reason: "process_restarted_requires_explicit_resume",
    });
    await dispatch("session.closed", {
      reason: "startup_recovery_complete",
    });
    const final = actor.getSnapshot();
    if (
      final.lifecycle !== "closed" ||
      final.privacyMode !== "muted" ||
      final.capture !== "stopped" ||
      final.playback.status !== "stopped" ||
      final.generation.status !== "idle"
    ) {
      throw new Error("recovered_session_not_safe");
    }
  }

  private async recoverActions(
    report: VoiceV3RecoveryReport,
  ): Promise<void> {
    const journal = new SqliteActionJournal(this.options.db);
    const authorization = new PersistentActionAuthorization(
      this.options.db,
      journal,
      {
        now: this.now,
        idFactory: randomUUID,
      },
    );
    const registry = this.options.registry ?? new ActionRegistry();
    const locks = new ActionResourceLockManager(
      this.options.db,
      journal,
      {
        now: this.now,
        idFactory: randomUUID,
      },
    );
    const worker = new ActionWorker(
      registry,
      journal,
      locks,
      {
        ownerId: `recovery-${randomUUID()}`,
        now: this.now,
        mode: "recovery-only",
      },
    );
    const initial = journal
      .listRecoverable(this.maxActions)
      .slice(0, this.maxActions);
    report.actions.scanned = initial.length;
    for (const transaction of initial) {
      try {
        const occurredAt = Math.max(
          this.now(),
          transaction.updatedAt,
        );
        if (
          transaction.state === "APPROVAL_REQUIRED" ||
          transaction.state === "APPROVED"
        ) {
          const approval =
            authorization.byTransaction(
              transaction.transactionId,
            );
          if (
            approval?.state === "pending" ||
            approval?.state === "approved"
          ) {
            authorization.invalidate(
              transaction.transactionId,
              "process_restarted",
              occurredAt,
            );
            report.actions.approvalsInvalidated += 1;
          } else {
            this.expireBeforeExecution(
              journal,
              transaction,
              occurredAt,
            );
            report.actions.preExecutionExpired += 1;
          }
          this.publishAction(
            journal.require(transaction.transactionId),
          );
          continue;
        }
        if (PRE_EXECUTION_STATES.has(transaction.state)) {
          this.expireBeforeExecution(
            journal,
            transaction,
            occurredAt,
          );
          report.actions.preExecutionExpired += 1;
          this.publishAction(
            journal.require(transaction.transactionId),
          );
          continue;
        }
        if (
          transaction.state === "EXECUTING" ||
          transaction.state === "COMMIT_OBSERVED"
        ) {
          const unknown = journal.transition({
            transactionId: transaction.transactionId,
            expectedState: transaction.state,
            nextState: "UNKNOWN",
            kind: "action.recovery_unknown",
            occurredAt,
            payload: {
              reason: "process_restarted_inflight",
            },
            patch: {
              outcomeCategory:
                "process_restarted_inflight_outcome_unknown",
              errorCategory: "reconciliation_required",
            },
          });
          report.actions.inflightMarkedUnknown += 1;
          this.publishAction(unknown);
        }
      } catch (error) {
        report.actions.failed += 1;
        this.issue(
          report,
          "action",
          errorCategory(error),
          transaction.transactionId,
        );
      }
    }

    report.actions.outboxesRecovered =
      journal.prepareOutboxesForRecovery(this.now());
    for (
      let index = 0;
      index < this.maxOutboxes;
      index += 1
    ) {
      const before = journal.listRecoverable(this.maxActions);
      const verifying = new Set(
        before
          .filter((item) => item.state === "VERIFYING")
          .map((item) => item.transactionId),
      );
      let recovered: StoredActionTransaction | null;
      try {
        recovered = await worker.runOnce();
      } catch (error) {
        report.actions.failed += 1;
        this.issue(
          report,
          "action",
          errorCategory(error),
          "outbox-recovery",
        );
        break;
      }
      if (!recovered) break;
      if (
        verifying.has(recovered.transactionId) &&
        recovered.state === "VERIFIED"
      ) {
        report.actions.receiptsVerified += 1;
      } else if (
        verifying.has(recovered.transactionId) &&
        recovered.state === "UNKNOWN"
      ) {
        report.actions.receiptRecoveryUnknown += 1;
      }
      this.publishAction(recovered);
    }

    const remaining = journal
      .listRecoverable(this.maxActions)
      .slice(0, this.maxActions);
    for (const transaction of remaining) {
      if (transaction.state === "VERIFYING") {
        try {
          const unknown = journal.transition({
            transactionId: transaction.transactionId,
            expectedState: "VERIFYING",
            nextState: "UNKNOWN",
            kind: "action.recovery_unknown",
            occurredAt: Math.max(
              this.now(),
              transaction.updatedAt,
            ),
            payload: {
              reason: "verification_outbox_unavailable",
            },
            patch: {
              outcomeCategory:
                "verification_recovery_unavailable",
              errorCategory: "reconciliation_required",
            },
          });
          report.actions.receiptRecoveryUnknown += 1;
          this.publishAction(unknown);
        } catch (error) {
          report.actions.failed += 1;
          this.issue(
            report,
            "action",
            errorCategory(error),
            transaction.transactionId,
          );
        }
      }
    }
    report.actions.manualReview = journal
      .listRecoverable(this.maxActions)
      .filter(
        (transaction) =>
          transaction.state === "UNKNOWN" ||
          transaction.state === "COMPENSATING",
      ).length;
  }

  private expireBeforeExecution(
    journal: SqliteActionJournal,
    transaction: StoredActionTransaction,
    occurredAt: number,
  ): void {
    journal.transition({
      transactionId: transaction.transactionId,
      expectedState: transaction.state,
      nextState: "EXPIRED",
      kind: "action.recovery_expired",
      occurredAt,
      payload: {
        reason: "process_restarted_before_execution",
      },
      patch: {
        errorCategory: "recovery_policy_expired",
      },
    });
  }

  private publishAction(
    transaction: StoredActionTransaction,
  ): void {
    this.options.onActionState?.(transaction);
  }

  private issue(
    report: VoiceV3RecoveryReport,
    scope: VoiceV3RecoveryIssue["scope"],
    category: string,
    subjectId: string,
  ): void {
    const issue = {
      scope,
      category: safeCategory(category),
      subjectId,
    };
    if (report.issues.length < 100) report.issues.push(issue);
    this.options.onIssue?.(issue);
  }
}

const PRE_EXECUTION_STATES = new Set([
  "PROPOSED",
  "VALIDATED",
  "RESOLVED",
  "AUTHORIZED",
  "QUEUED",
]);

function boundedLimit(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("Invalid V3 recovery limit");
  }
  return Math.min(10_000, value);
}

function errorCategory(error: unknown): string {
  return safeCategory(
    error instanceof Error ? error.name : "unknown_error",
  );
}

function safeCategory(value: string): string {
  const normalized = String(value)
    .replace(/[^A-Za-z0-9._:-]/g, "_")
    .slice(0, 128);
  return normalized || "unknown_error";
}
