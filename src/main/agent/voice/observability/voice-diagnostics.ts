import type { VoiceProviderTelemetry } from "../providers/types";

export interface DiagnosticsProviderState {
  providerId: string;
  kind: "stt" | "tts";
  locality: "local" | "cloud";
  runtimeState: string;
  circuitState: string;
  consecutiveFailures: number;
  warm: boolean;
  healthState?: string;
  retryAtMs?: number;
  lastLatencyMs?: number;
  errorRate: number;
  operations: number;
  bytesSent: number;
  bytesReceived: number;
  audioMs: number;
  costMicros: number;
}

export interface DiagnosticsSelection {
  kind: "stt" | "tts";
  providerId: string;
  locality: "local" | "cloud";
  traceId: string;
  turnId: number;
  reason: string;
  fallbackReason?: string;
  selectedAtMs: number;
}

export interface DiagnosticsWaterfallSpan {
  stage: string;
  elapsedMs: number;
  atMs: number;
}

export interface VoiceDiagnosticsSnapshot {
  generatedAtMs: number;
  diagnosticMode: { active: boolean; expiresAtMs?: number };
  providers: DiagnosticsProviderState[];
  activeSelections: DiagnosticsSelection[];
  lastTurn?: {
    traceId: string;
    sessionId: string;
    turnId: number;
    generation: number;
    state?: string;
    spans: DiagnosticsWaterfallSpan[];
    cancellationReason?: string;
  };
  audio: {
    duplexMode: "full" | "command" | "half" | "unknown";
    duplexReason?: string;
    deviceLabel?: string;
    inputRouting?: string;
    echoCancellation?: boolean;
    headset?: boolean;
    vadState?: string;
    speakerUnderruns: number;
  };
  counters: {
    fallbacks: number;
    cancellations: number;
    circuitOpens: number;
    stateViolations: number;
    privacyAnomalies: number;
    permissionAnomalies: number;
    postCancelDrops: number;
  };
  rollout?: {
    cohort: number;
    disabledFlags: string[];
    lastRollbackReason?: string;
    lastRollbackAtMs?: number;
  };
  v3: {
    session?: {
      sessionId: string;
      traceId: string;
      eventKind: string;
      sessionOffset: number;
      lifecycle: string;
      privacyMode: string;
      capture: string;
      floor: string;
      turnPhase: string;
      generationId: number;
      generationStatus: string;
      playbackStatus: string;
      highestAcknowledgedSample: number;
    };
    action?: {
      actionId: string;
      actionVersion: string;
      state: string;
      riskClass: string;
      sideEffect: string;
      attemptCount: number;
      outcomeCategory?: string;
      errorCategory?: string;
    };
    recovery?: {
      sessionsScanned: number;
      sessionsSafelyClosed: number;
      effectsSettled: number;
      actionsScanned: number;
      preExecutionExpired: number;
      inflightMarkedUnknown: number;
      receiptsVerified: number;
      manualReview: number;
      issueCount: number;
      elapsedMs: number;
    };
    sessionEvents: number;
    actionTransitions: number;
    recoveries: number;
  };
}

interface MutableProviderState extends DiagnosticsProviderState {
  errors: number;
}

interface TurnTrace {
  traceId: string;
  sessionId: string;
  turnId: number;
  generation: number;
  state?: string;
  spans: DiagnosticsWaterfallSpan[];
  cancellationReason?: string;
  updatedAtMs: number;
}

export interface VoiceDiagnosticsOptions {
  now?: () => number;
  maxTraces?: number;
}

/** Local, content-free diagnostics store shared by main and settings IPC. */
export class VoiceDiagnostics {
  private readonly now: () => number;
  private readonly maxTraces: number;
  private readonly providers = new Map<string, MutableProviderState>();
  private readonly selections = new Map<"stt" | "tts", DiagnosticsSelection>();
  private readonly traces = new Map<string, TurnTrace>();
  private diagnosticModeExpiresAtMs = 0;
  private audio: VoiceDiagnosticsSnapshot["audio"] = {
    duplexMode: "unknown",
    speakerUnderruns: 0,
  };
  private counters: VoiceDiagnosticsSnapshot["counters"] = {
    fallbacks: 0,
    cancellations: 0,
    circuitOpens: 0,
    stateViolations: 0,
    privacyAnomalies: 0,
    permissionAnomalies: 0,
    postCancelDrops: 0,
  };
  private rollout: VoiceDiagnosticsSnapshot["rollout"];
  private v3: VoiceDiagnosticsSnapshot["v3"] = {
    sessionEvents: 0,
    actionTransitions: 0,
    recoveries: 0,
  };

  constructor(options: VoiceDiagnosticsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxTraces = Math.max(1, Math.min(100, options.maxTraces ?? 20));
  }

  recordProviderState(snapshot: {
    providerId: string;
    kind: "stt" | "tts";
    locality: "local" | "cloud";
    runtimeState: string;
    circuitState: string;
    consecutiveFailures: number;
    lastHealth?: { state?: string; retryAtMs?: number };
  }): void {
    const state = this.provider(snapshot.providerId, snapshot.kind, snapshot.locality);
    const opened = state.circuitState !== "open" && snapshot.circuitState === "open";
    state.runtimeState = safeIdentifier(snapshot.runtimeState);
    state.circuitState = safeIdentifier(snapshot.circuitState);
    state.consecutiveFailures = boundedInt(snapshot.consecutiveFailures);
    state.warm = snapshot.runtimeState === "warm";
    state.healthState = snapshot.lastHealth?.state
      ? safeIdentifier(snapshot.lastHealth.state)
      : undefined;
    state.retryAtMs = finiteOrUndefined(snapshot.lastHealth?.retryAtMs);
    if (opened) this.counters.circuitOpens += 1;
  }

  recordProviderTelemetry(event: VoiceProviderTelemetry): void {
    const state = this.provider(event.providerId, event.kind, event.locality);
    state.operations += 1;
    if (event.outcome === "error") state.errors += 1;
    state.errorRate = state.errors / Math.max(1, state.operations);
    state.lastLatencyMs = boundedNumber(event.elapsedMs);
    state.bytesSent += boundedInt(event.usage?.bytesSent ?? 0);
    state.bytesReceived += boundedInt(event.usage?.bytesReceived ?? 0);
    state.audioMs += boundedInt(
      (event.usage?.audioInputMs ?? 0) + (event.usage?.audioOutputMs ?? 0),
    );
    state.costMicros += boundedInt(event.usage?.costMicros ?? 0);
    if (event.outcome === "cancelled") this.counters.cancellations += 1;
    if (event.lateOutputCount > 0) this.counters.postCancelDrops += boundedInt(event.lateOutputCount);
    this.recordSpan(
      {
        traceId: event.traceId,
        sessionId: event.sessionId,
        turnId: event.turnId,
        generation: event.generation,
      },
      `${event.kind}.${event.operation}.${event.outcome}`,
      event.elapsedMs,
    );
    if (event.firstOutputMs !== undefined) {
      this.recordSpan(
        {
          traceId: event.traceId,
          sessionId: event.sessionId,
          turnId: event.turnId,
          generation: event.generation,
        },
        `${event.kind}.first_output`,
        event.firstOutputMs,
      );
    }
  }

  providerStats(providerId: string): {
    recentLatencyMs?: number;
    recentErrorRate: number;
    estimatedCostMicros: number;
  } {
    const state = this.providers.get(providerId);
    return {
      recentLatencyMs: state?.lastLatencyMs,
      recentErrorRate: state?.errorRate ?? 0,
      estimatedCostMicros: state
        ? state.costMicros / Math.max(1, state.operations)
        : 0,
    };
  }

  recordSelection(selection: Omit<DiagnosticsSelection, "selectedAtMs">): void {
    this.selections.set(selection.kind, {
      ...selection,
      providerId: safeIdentifier(selection.providerId),
      reason: redactDiagnosticMetadata(selection.reason),
      fallbackReason: selection.fallbackReason
        ? redactDiagnosticMetadata(selection.fallbackReason)
        : undefined,
      selectedAtMs: this.now(),
    });
  }

  recordFallback(kind: "stt" | "tts", reason: string): void {
    this.counters.fallbacks += 1;
    const selection = this.selections.get(kind);
    if (selection) selection.fallbackReason = redactDiagnosticMetadata(reason);
  }

  recordSpan(
    context: {
      traceId: string;
      sessionId: string;
      turnId: number;
      generation: number;
    },
    stage: string,
    elapsedMs: number,
  ): void {
    const trace = this.trace(context);
    trace.spans.push({
      stage: safeIdentifier(stage),
      elapsedMs: boundedNumber(elapsedMs),
      atMs: this.now(),
    });
    if (trace.spans.length > 64) trace.spans.splice(0, trace.spans.length - 64);
    trace.updatedAtMs = this.now();
  }

  recordState(context: {
    traceId: string;
    sessionId: string;
    turnId: number;
    generation: number;
    state: string;
  }): void {
    const trace = this.trace(context);
    trace.state = safeIdentifier(context.state);
    trace.updatedAtMs = this.now();
  }

  recordCancellation(
    context: { traceId: string; sessionId: string; turnId: number; generation: number },
    reason: string,
  ): void {
    const trace = this.trace(context);
    trace.cancellationReason = redactDiagnosticMetadata(reason);
    trace.updatedAtMs = this.now();
    this.counters.cancellations += 1;
  }

  recordAudio(value: {
    duplexMode?: "full" | "command" | "half";
    duplexReason?: string;
    deviceLabel?: string;
    inputRouting?: string;
    echoCancellation?: boolean;
    headset?: boolean;
    vadState?: string;
    speakerUnderrun?: boolean;
  }): void {
    if (value.duplexMode) this.audio.duplexMode = value.duplexMode;
    if (value.duplexReason) this.audio.duplexReason = redactDiagnosticMetadata(value.duplexReason);
    if (value.deviceLabel !== undefined)
      this.audio.deviceLabel = redactDiagnosticMetadata(value.deviceLabel).slice(0, 80);
    if (value.inputRouting)
      this.audio.inputRouting = safeIdentifier(value.inputRouting);
    if (value.echoCancellation !== undefined)
      this.audio.echoCancellation = value.echoCancellation;
    if (value.headset !== undefined) this.audio.headset = value.headset;
    if (value.vadState) this.audio.vadState = safeIdentifier(value.vadState);
    if (value.speakerUnderrun) this.audio.speakerUnderruns += 1;
  }

  recordAnomaly(
    kind: "state" | "privacy" | "permission" | "post-cancel",
  ): void {
    if (kind === "state") this.counters.stateViolations += 1;
    if (kind === "privacy") this.counters.privacyAnomalies += 1;
    if (kind === "permission") this.counters.permissionAnomalies += 1;
    if (kind === "post-cancel") this.counters.postCancelDrops += 1;
  }

  setRollout(value: VoiceDiagnosticsSnapshot["rollout"]): void {
    this.rollout = value
      ? {
          ...value,
          disabledFlags: value.disabledFlags.map(safeIdentifier),
          lastRollbackReason: value.lastRollbackReason
            ? redactDiagnosticMetadata(value.lastRollbackReason)
            : undefined,
        }
      : undefined;
  }

  recordV3Session(value: NonNullable<
    VoiceDiagnosticsSnapshot["v3"]["session"]
  >): void {
    this.v3.sessionEvents += 1;
    this.v3.session = {
      sessionId: safeIdentifier(value.sessionId),
      traceId: safeIdentifier(value.traceId),
      eventKind: safeIdentifier(value.eventKind),
      sessionOffset: boundedInt(value.sessionOffset),
      lifecycle: safeIdentifier(value.lifecycle),
      privacyMode: safeIdentifier(value.privacyMode),
      capture: safeIdentifier(value.capture),
      floor: safeIdentifier(value.floor),
      turnPhase: safeIdentifier(value.turnPhase),
      generationId: boundedInt(value.generationId),
      generationStatus: safeIdentifier(
        value.generationStatus,
      ),
      playbackStatus: safeIdentifier(value.playbackStatus),
      highestAcknowledgedSample: boundedInt(
        value.highestAcknowledgedSample,
      ),
    };
  }

  recordV3Action(value: NonNullable<
    VoiceDiagnosticsSnapshot["v3"]["action"]
  >): void {
    this.v3.actionTransitions += 1;
    this.v3.action = {
      actionId: safeIdentifier(value.actionId),
      actionVersion: safeIdentifier(value.actionVersion),
      state: safeIdentifier(value.state),
      riskClass: safeIdentifier(value.riskClass),
      sideEffect: safeIdentifier(value.sideEffect),
      attemptCount: boundedInt(value.attemptCount),
      outcomeCategory: value.outcomeCategory
        ? safeIdentifier(value.outcomeCategory)
        : undefined,
      errorCategory: value.errorCategory
        ? safeIdentifier(value.errorCategory)
        : undefined,
    };
  }

  recordV3Recovery(value: NonNullable<
    VoiceDiagnosticsSnapshot["v3"]["recovery"]
  >): void {
    this.v3.recoveries += 1;
    this.v3.recovery = {
      sessionsScanned: boundedInt(value.sessionsScanned),
      sessionsSafelyClosed: boundedInt(
        value.sessionsSafelyClosed,
      ),
      effectsSettled: boundedInt(value.effectsSettled),
      actionsScanned: boundedInt(value.actionsScanned),
      preExecutionExpired: boundedInt(
        value.preExecutionExpired,
      ),
      inflightMarkedUnknown: boundedInt(
        value.inflightMarkedUnknown,
      ),
      receiptsVerified: boundedInt(value.receiptsVerified),
      manualReview: boundedInt(value.manualReview),
      issueCount: boundedInt(value.issueCount),
      elapsedMs: boundedNumber(value.elapsedMs),
    };
  }

  enableDiagnosticMode(userInitiated: boolean, ttlMs = 10 * 60_000): boolean {
    if (!userInitiated) return false;
    this.diagnosticModeExpiresAtMs =
      this.now() + Math.max(60_000, Math.min(15 * 60_000, ttlMs));
    return true;
  }

  disableDiagnosticMode(): void {
    this.diagnosticModeExpiresAtMs = 0;
  }

  snapshot(): VoiceDiagnosticsSnapshot {
    const now = this.now();
    const lastTurn = [...this.traces.values()].sort(
      (a, b) => b.updatedAtMs - a.updatedAtMs,
    )[0];
    return {
      generatedAtMs: now,
      diagnosticMode: {
        active: this.diagnosticModeExpiresAtMs > now,
        expiresAtMs:
          this.diagnosticModeExpiresAtMs > now
            ? this.diagnosticModeExpiresAtMs
            : undefined,
      },
      providers: [...this.providers.values()].map(({ errors: _errors, ...state }) => ({ ...state })),
      activeSelections: [...this.selections.values()].map((selection) => ({ ...selection })),
      lastTurn: lastTurn
        ? {
            traceId: safeIdentifier(lastTurn.traceId),
            sessionId: safeIdentifier(lastTurn.sessionId),
            turnId: lastTurn.turnId,
            generation: lastTurn.generation,
            state: lastTurn.state,
            spans: lastTurn.spans.map((span) => ({ ...span })),
            cancellationReason: lastTurn.cancellationReason,
          }
        : undefined,
      audio: { ...this.audio },
      counters: { ...this.counters },
      rollout: this.rollout
        ? { ...this.rollout, disabledFlags: [...this.rollout.disabledFlags] }
        : undefined,
      v3: {
        ...this.v3,
        session: this.v3.session
          ? { ...this.v3.session }
          : undefined,
        action: this.v3.action
          ? { ...this.v3.action }
          : undefined,
        recovery: this.v3.recovery
          ? { ...this.v3.recovery }
          : undefined,
      },
    };
  }

  reset(): void {
    this.providers.clear();
    this.selections.clear();
    this.traces.clear();
    this.diagnosticModeExpiresAtMs = 0;
    this.audio = { duplexMode: "unknown", speakerUnderruns: 0 };
    this.counters = {
      fallbacks: 0,
      cancellations: 0,
      circuitOpens: 0,
      stateViolations: 0,
      privacyAnomalies: 0,
      permissionAnomalies: 0,
      postCancelDrops: 0,
    };
    this.rollout = undefined;
    this.v3 = {
      sessionEvents: 0,
      actionTransitions: 0,
      recoveries: 0,
    };
  }

  private provider(
    providerId: string,
    kind: "stt" | "tts",
    locality: "local" | "cloud",
  ): MutableProviderState {
    let state = this.providers.get(providerId);
    if (!state) {
      state = {
        providerId: safeIdentifier(providerId),
        kind,
        locality,
        runtimeState: "installed",
        circuitState: "closed",
        consecutiveFailures: 0,
        warm: false,
        errorRate: 0,
        operations: 0,
        errors: 0,
        bytesSent: 0,
        bytesReceived: 0,
        audioMs: 0,
        costMicros: 0,
      };
      this.providers.set(providerId, state);
    }
    return state;
  }

  private trace(context: {
    traceId: string;
    sessionId: string;
    turnId: number;
    generation: number;
  }): TurnTrace {
    let trace = this.traces.get(context.traceId);
    if (!trace) {
      trace = {
        traceId: safeIdentifier(context.traceId),
        sessionId: safeIdentifier(context.sessionId),
        turnId: boundedInt(context.turnId),
        generation: boundedInt(context.generation),
        spans: [],
        updatedAtMs: this.now(),
      };
      this.traces.set(context.traceId, trace);
      if (this.traces.size > this.maxTraces) {
        const oldest = [...this.traces.entries()].sort(
          (a, b) => a[1].updatedAtMs - b[1].updatedAtMs,
        )[0];
        if (oldest) this.traces.delete(oldest[0]);
      }
    }
    return trace;
  }
}

export function redactDiagnosticMetadata(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, "Bearer [redacted]")
    .replace(/([?&](?:token|key|sig|signature|code|secret)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/\b((?:token|api[-_]?key|secret|signature)\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
    .replace(/(?:[A-Za-z]:\\|\/Users\/|\/home\/)[^\s]+/g, "[redacted-path]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function safeIdentifier(value: string): string {
  return String(value).replace(/[^A-Za-z0-9_.:@-]/g, "-").slice(0, 180);
}

function boundedInt(value: number): number {
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(finite(value))));
}

function boundedNumber(value: number): number {
  return Math.max(0, Math.min(86_400_000, finite(value)));
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function finiteOrUndefined(value: number | undefined): number | undefined {
  return value === undefined || !Number.isFinite(value) ? undefined : value;
}
