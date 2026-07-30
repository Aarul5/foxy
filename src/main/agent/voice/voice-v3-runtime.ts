import * as path from "path";
import type Database from "better-sqlite3";
import { ActionRegistry } from "../actions/registry";
import {
  VoiceV3RecoveryCoordinator,
  type VoiceV3RecoveryReport,
} from "../session-v3/recovery-coordinator";
import {
  VoiceV3TraceProjector,
} from "./observability/v3-trace-projector";
import type {
  VoiceDiagnostics,
} from "./observability/voice-diagnostics";
import {
  VoiceV3ReleaseGuard,
  type VoiceV3ReleaseReadiness,
} from "./release-readiness/v3-release-readiness";
import type {
  VoiceRolloutController,
} from "./rollout/rollout-controller";

export interface VoiceV3RuntimeCompositionOptions {
  diagnostics: VoiceDiagnostics;
  rollout: VoiceRolloutController;
  actionRegistry?: ActionRegistry;
  releaseEvidence?: readonly unknown[];
  now?: () => number;
  openDb?: (dbPath: string) => {
    db: Database.Database;
  };
  audit?: (
    event: string,
    metadata: Readonly<
      Record<string, string | number | boolean>
    >,
  ) => void;
}

/**
 * V3-only production composition root. It owns startup recovery, canonical
 * trace projection, release evidence gates, and the exact action registry.
 * It intentionally imports no legacy VoiceSession, ConversationManager,
 * ManagedVoiceSession, renderer dialogue FSM, wake route, or [CONFIRM] parser.
 */
export class VoiceV3RuntimeComposition {
  readonly traceProjector: VoiceV3TraceProjector;
  readonly actionRegistry: ActionRegistry;
  readonly releaseGuard: VoiceV3ReleaseGuard;
  private recoveryStarted = false;

  constructor(
    private readonly options: VoiceV3RuntimeCompositionOptions,
  ) {
    if (
      !options?.diagnostics ||
      !options.rollout
    ) {
      throw new Error(
        "Invalid V3 runtime composition options",
      );
    }
    this.traceProjector = new VoiceV3TraceProjector(
      options.diagnostics,
    );
    this.actionRegistry =
      options.actionRegistry ?? new ActionRegistry();
    this.releaseGuard = new VoiceV3ReleaseGuard(
      options.releaseEvidence ?? [],
      options.now ?? Date.now,
    );
  }

  async recover(
    dbPath: string,
  ): Promise<VoiceV3RecoveryReport> {
    if (
      this.recoveryStarted ||
      typeof dbPath !== "string" ||
      !path.isAbsolute(dbPath)
    ) {
      throw new Error(
        "V3 recovery must run once against an absolute database path",
      );
    }
    this.recoveryStarted = true;
    const opened = this.options.openDb
      ? this.options.openDb(dbPath)
      : (
          require("../db") as typeof import("../db")
        ).openAgentDb(dbPath);
    try {
      const coordinator =
        new VoiceV3RecoveryCoordinator({
          db: opened.db,
          registry: this.actionRegistry,
          now: this.options.now,
          onSessionEvent:
            this.traceProjector.observeSessionEvent,
          onActionState:
            this.traceProjector.observeActionState,
          onIssue: (issue) =>
            this.options.audit?.(
              "v3.recovery_issue",
              {
                scope: issue.scope,
                category: issue.category,
                subjectId: issue.subjectId,
              },
            ),
        });
      const report = await coordinator.recover();
      this.traceProjector.observeRecovery(report);
      this.options.audit?.(
        "v3.recovery_complete",
        recoveryAuditMetadata(report),
      );
      if (report.issues.length > 0) {
        this.options.diagnostics.recordAnomaly(
          "state",
        );
        this.options.rollout.record(
          "v3-recovery",
          "startup recovery reported an integrity issue",
        );
      }
      if (report.actions.manualReview > 0) {
        this.options.rollout.record(
          "v3-action-safety",
          "action reconciliation requires manual review",
        );
      }
      return report;
    } finally {
      opened.db.close();
    }
  }

  releaseReadiness(): VoiceV3ReleaseReadiness {
    return this.releaseGuard.snapshot();
  }
}

function recoveryAuditMetadata(
  report: VoiceV3RecoveryReport,
): Readonly<
  Record<string, string | number | boolean>
> {
  return {
    sessionsScanned: report.sessions.scanned,
    sessionsSafelyClosed:
      report.sessions.safelyClosed,
    effectsSettled: report.sessions.effectsSettled,
    actionsScanned: report.actions.scanned,
    preExecutionExpired:
      report.actions.preExecutionExpired,
    inflightMarkedUnknown:
      report.actions.inflightMarkedUnknown,
    receiptsVerified:
      report.actions.receiptsVerified,
    manualReview: report.actions.manualReview,
    issues: report.issues.length,
  };
}
