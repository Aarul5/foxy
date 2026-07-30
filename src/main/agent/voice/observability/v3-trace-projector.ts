import type {
  StoredActionTransaction,
} from "../../actions/contracts";
import type {
  StoredSessionEvent,
} from "../../session-v3/events";
import type {
  VoiceV3RecoveryReport,
} from "../../session-v3/recovery-coordinator";
import type {
  SessionProjection,
} from "../../session-v3/state";
import {
  VoiceDiagnostics,
} from "./voice-diagnostics";

/**
 * Content-free V3 observability projection. It consumes committed authority
 * records only and intentionally has no fields for transcript, prompt, audio,
 * action arguments, action results, filesystem paths, or credentials.
 */
export class VoiceV3TraceProjector {
  constructor(private readonly diagnostics: VoiceDiagnostics) {}

  readonly observeSessionEvent = (
    event: StoredSessionEvent,
    state: SessionProjection,
  ): void => {
    this.diagnostics.recordV3Session({
      sessionId: event.sessionId,
      traceId: event.traceId,
      eventKind: event.kind,
      sessionOffset: event.sessionOffset,
      lifecycle: state.lifecycle,
      privacyMode: state.privacyMode,
      capture: state.capture,
      floor: state.floor,
      turnPhase: state.turn.phase,
      generationId: state.generation.currentId,
      generationStatus: state.generation.status,
      playbackStatus: state.playback.status,
      highestAcknowledgedSample:
        state.playback.highestAcknowledgedSample,
    });
  };

  readonly observeActionState = (
    transaction: StoredActionTransaction,
  ): void => {
    this.diagnostics.recordV3Action({
      actionId: transaction.actionId,
      actionVersion: transaction.actionVersion,
      state: transaction.state,
      riskClass: transaction.riskClass,
      sideEffect: transaction.sideEffect,
      attemptCount: transaction.attemptCount,
      outcomeCategory:
        transaction.outcomeCategory ?? undefined,
      errorCategory: transaction.errorCategory ?? undefined,
    });
  };

  readonly observeRecovery = (
    report: VoiceV3RecoveryReport,
  ): void => {
    this.diagnostics.recordV3Recovery({
      sessionsScanned: report.sessions.scanned,
      sessionsSafelyClosed:
        report.sessions.safelyClosed,
      effectsSettled: report.sessions.effectsSettled,
      actionsScanned: report.actions.scanned,
      preExecutionExpired:
        report.actions.preExecutionExpired,
      inflightMarkedUnknown:
        report.actions.inflightMarkedUnknown,
      receiptsVerified: report.actions.receiptsVerified,
      manualReview: report.actions.manualReview,
      issueCount: report.issues.length,
      elapsedMs: Math.max(
        0,
        report.finishedAt - report.startedAt,
      ),
    });
  };
}
