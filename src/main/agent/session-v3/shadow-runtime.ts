import { createHash } from "crypto";
import type Database from "better-sqlite3";
import type { AuthoritativeVoiceState } from "../../../shared/voice-orchestration";
import type { ProviderRoutePin, SessionCommand } from "./commands";
import { EffectSupervisor } from "./effect-supervisor";
import { SqliteSessionEventStore } from "./event-store";
import { SessionActor } from "./session-actor";
import type { SessionProjection } from "./state";

export interface LegacyVoiceShadowObservation {
  state: AuthoritativeVoiceState;
  traceId: string;
  sessionId: string;
  turnId: number;
  generation: number;
  enteredAtMs: number;
}

export interface VoiceV3ShadowDiagnostic {
  kind: "comparison" | "error";
  legacyState: AuthoritativeVoiceState;
  sessionOffset: number;
  targetLifecycle: SessionProjection["lifecycle"];
  targetTurnPhase: SessionProjection["turn"]["phase"];
  targetGeneration: number;
  targetGenerationStatus: SessionProjection["generation"]["status"];
  targetFloor: SessionProjection["floor"];
  targetPlayback: SessionProjection["playback"]["status"];
  aligned: boolean;
  category: string;
  severity: "info" | "warning" | "critical";
}

export interface VoiceV3ShadowRuntimeOptions {
  dbPath: string;
  sessionId: string;
  policyVersion: string;
  now?: () => number;
  monotonicNow?: () => number;
  onDiagnostic?: (diagnostic: VoiceV3ShadowDiagnostic) => void;
}

export class VoiceV3ShadowRuntime {
  private commandSequence = 0;
  private lastMonotonicMs = 0;
  private chain: Promise<void> = Promise.resolve();
  private closing = false;

  private constructor(
    private readonly options: VoiceV3ShadowRuntimeOptions,
    private readonly db: Database.Database,
    private readonly supervisor: EffectSupervisor,
    private readonly actor: SessionActor,
  ) {}

  static async open(
    options: VoiceV3ShadowRuntimeOptions,
  ): Promise<VoiceV3ShadowRuntime> {
    const { openAgentDb } = require("../db") as typeof import("../db");
    const opened = openAgentDb(options.dbPath);
    try {
      return await VoiceV3ShadowRuntime.attach(options, opened.db);
    } catch (error) {
      opened.db.close();
      throw error;
    }
  }

  /** Test/composition seam for an already migrated, exclusively owned DB. */
  static async attach(
    options: VoiceV3ShadowRuntimeOptions,
    db: Database.Database,
  ): Promise<VoiceV3ShadowRuntime> {
    const store = new SqliteSessionEventStore(db);
    const supervisor = new EffectSupervisor({
      store,
      runners: [],
      now: options.now,
    });
    const actor = await SessionActor.create({
      sessionId: options.sessionId,
      policyVersion: options.policyVersion,
      policySnapshotId: options.policyVersion,
      store,
      effects: supervisor,
      effectMode: "disabled",
      now: options.now,
    });
    const runtime = new VoiceV3ShadowRuntime(
      options,
      db,
      supervisor,
      actor,
    );
    await runtime.dispatch(
      "session.open",
      {
        privacyMode: "local_monitor",
        listeningMode: "continuous",
        policySnapshotId: options.policyVersion,
      },
      "system",
      "shadow-open",
    );
    return runtime;
  }

  observe(
    observation: LegacyVoiceShadowObservation,
  ): Promise<VoiceV3ShadowDiagnostic> {
    if (this.closing) {
      return Promise.reject(new Error("V3 shadow runtime is closing"));
    }
    const operation = this.chain.then(() => this.applyObservation(observation));
    this.chain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  snapshot(): SessionProjection {
    return this.actor.getSnapshot();
  }

  async dispose(): Promise<void> {
    if (this.closing) {
      await this.chain;
      return;
    }
    this.closing = true;
    await this.chain;
    const state = this.actor.getSnapshot();
    if (state.lifecycle === "open" || state.lifecycle === "recovering") {
      await this.dispatch(
        "session.close",
        { reason: "shadow_disabled" },
        "system",
        "shadow-close",
      );
      await this.dispatch(
        "session.closed",
        { reason: "shadow_disabled" },
        "system",
        "shadow-closed",
      );
    }
    await this.actor.drain();
    await this.actor.dispose();
    await this.supervisor.dispose();
    this.db.close();
  }

  private async applyObservation(
    observation: LegacyVoiceShadowObservation,
  ): Promise<VoiceV3ShadowDiagnostic> {
    try {
      validateObservation(observation);
      switch (observation.state) {
        case "listening":
          await this.ensureListening(observation);
          break;
        case "thinking":
          await this.ensureThinking(observation);
          break;
        case "executing_tool":
          await this.ensureThinking(observation);
          break;
        case "speaking":
          await this.ensureSpeaking(observation);
          break;
        case "interrupted":
          await this.ensureInterrupted(observation);
          break;
        case "idle":
          await this.ensureIdle(observation);
          break;
      }
      const diagnostic = compareShadowState(
        observation.state,
        this.actor.getSnapshot(),
      );
      this.options.onDiagnostic?.(diagnostic);
      return diagnostic;
    } catch (error) {
      const state = this.actor.getSnapshot();
      const diagnostic: VoiceV3ShadowDiagnostic = {
        kind: "error",
        legacyState: observation.state,
        sessionOffset: state.lastOffset,
        targetLifecycle: state.lifecycle,
        targetTurnPhase: state.turn.phase,
        targetGeneration: state.generation.currentId,
        targetGenerationStatus: state.generation.status,
        targetFloor: state.floor,
        targetPlayback: state.playback.status,
        aligned: false,
        category:
          error instanceof Error
            ? `shadow_${error.name.toLowerCase()}`
            : "shadow_unknown_error",
        severity: "critical",
      };
      this.options.onDiagnostic?.(diagnostic);
      return diagnostic;
    }
  }

  private async ensureListening(
    observation: LegacyVoiceShadowObservation,
  ): Promise<void> {
    let state = this.actor.getSnapshot();
    if (state.capture !== "live") {
      await this.dispatch(
        "capture.started",
        { deviceEpoch: 0, sourceSample: 0 },
        "renderer",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
    }
    const candidateId = candidateIdFor(observation);
    if (
      state.speechCandidate &&
      state.speechCandidate.candidateId !== candidateId
    ) {
      await this.dispatch(
        "speech.candidate.end",
        {
          candidateId: state.speechCandidate.candidateId,
          reason: "legacy_turn_changed",
        },
        "turn_detector",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
    }
    if (!state.speechCandidate) {
      await this.dispatch(
        "speech.candidate.start",
        {
          candidateId,
          deviceEpoch: 0,
          sourceSample: 0,
          echoRisk: "low",
        },
        "vad",
        observation.traceId,
      );
    }
  }

  private async ensureThinking(
    observation: LegacyVoiceShadowObservation,
  ): Promise<void> {
    let state = this.actor.getSnapshot();
    if (
      state.turn.phase === "responding" &&
      state.turn.activeTurnId === turnIdFor(observation)
    ) {
      return;
    }
    if (
      state.turn.activeTurnId &&
      state.turn.activeTurnId !== turnIdFor(observation) &&
      state.turn.phase !== "completed" &&
      state.turn.phase !== "canceled"
    ) {
      await this.ensureIdle(observation);
    }
    await this.ensureListening(observation);
    state = this.actor.getSnapshot();
    const candidateId = state.speechCandidate?.candidateId;
    if (!candidateId) throw new Error("Shadow speech candidate unavailable");
    if (!state.endpointCandidate) {
      await this.dispatch(
        "endpoint.candidate",
        {
          candidateId,
          transcriptRevisionId: revisionIdFor(observation),
          confidence: 1,
        },
        "turn_detector",
        observation.traceId,
      );
    }
    state = this.actor.getSnapshot();
    if (
      state.turn.phase === "none" ||
      state.turn.phase === "completed" ||
      state.turn.phase === "canceled"
    ) {
      await this.dispatch(
        "endpoint.commit",
        {
          candidateId,
          turnId: turnIdFor(observation),
          transcriptRevisionId: revisionIdFor(observation),
          contentRef: contentRefFor(observation),
        },
        "turn_detector",
        observation.traceId,
      );
    }
    state = this.actor.getSnapshot();
    if (state.turn.phase === "committed") {
      if (state.turn.intent.status === "pending") {
        await this.dispatch(
          "intent.adjudicate",
          {
            turnId: state.turn.activeTurnId as string,
            decisionId: `shadow-decision-${observation.turnId}`,
            classification: "conversation",
            confidence: 1,
            reason: "legacy_committed_turn",
            explicitCommand: false,
            actionPermission: "forbidden",
          },
          "turn_detector",
          observation.traceId,
        );
        state = this.actor.getSnapshot();
      }
      await this.dispatch(
        "generation.start",
        {
          turnId: state.turn.activeTurnId as string,
          requestId: modelRequestIdFor(observation),
          contextRef: contentRefFor(observation),
          route: shadowRoute(
            "model",
            modelRequestIdFor(observation),
          ),
        },
        "session",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
      const request = state.providerRequests[modelRequestIdFor(observation)];
      if (request?.status === "requested") {
        await this.dispatch(
          "provider.output",
          {
            requestId: request.requestId,
            routeId: request.routeId,
            outputKind: "model_delta",
            sequence: 0,
            resultRef: `shadow-model-output-${observation.turnId}-${observation.generation}`,
            final: false,
          },
          "model",
          observation.traceId,
        );
      }
    }
  }

  private async ensureSpeaking(
    observation: LegacyVoiceShadowObservation,
  ): Promise<void> {
    await this.ensureThinking(observation);
    let state = this.actor.getSnapshot();
    if (state.playback.status === "playing") return;
    if (
      state.generation.status !== "active" ||
      !state.turn.activeTurnId
    ) {
      throw new Error("Shadow generation unavailable for playback");
    }
    const utteranceId = utteranceIdFor(
      state.turn.activeTurnId,
      state.generation.currentId,
    );
    if (!state.plannedUtterances[utteranceId]) {
      await this.dispatch(
        "utterance.plan",
        {
          turnId: state.turn.activeTurnId,
          utteranceId,
          generationId: state.generation.currentId,
          textRef: `shadow-text-${state.generation.currentId}`,
          textHash: createHash("sha256")
            .update(utteranceId)
            .digest("hex"),
          textLength: 20,
          totalSamples: 1_000,
          requestId: `shadow-tts-request-${state.turn.activeTurnId}-${state.generation.currentId}`,
          route: shadowRoute(
            "tts",
            `shadow-tts-request-${state.turn.activeTurnId}-${state.generation.currentId}`,
          ),
        },
        "tts",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
    }
    if (!state.utteranceAlignments[utteranceId]) {
      await this.dispatch(
        "utterance.align",
        {
          utteranceId,
          generationId: state.generation.currentId,
          alignmentId: `shadow-alignment-${state.generation.currentId}`,
          precision: "unknown",
          segments: [],
        },
        "tts",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
    }
    if (!state.scheduledAudio[utteranceId]) {
      await this.dispatch(
        "audio.schedule",
        {
          utteranceId,
          generationId: state.generation.currentId,
          chunkSequence: 0,
          sourceSampleRate: 24_000,
          sourceSampleStart: 0,
          sourceSampleCount: 1_000,
          contentHash: createHash("sha256")
            .update(`shadow-audio-${utteranceId}`)
            .digest("hex"),
        },
        "tts",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
    }
    const scheduled = state.scheduledAudio[utteranceId].chunks[0];
    await this.dispatch(
      "playback.started",
      {
        utteranceId,
        generationId: state.generation.currentId,
        deviceEpoch: 0,
        sourceSample: 0,
        ackSequence: 0,
        chunkSequence: scheduled.chunkSequence,
        contentHash: scheduled.contentHash,
        confidence: "scheduler_estimate",
      },
      "speaker",
      observation.traceId,
    );
  }

  private async ensureInterrupted(
    observation: LegacyVoiceShadowObservation,
  ): Promise<void> {
    let state = this.actor.getSnapshot();
    if (
      state.playback.status === "playing" &&
      state.generation.status === "active"
    ) {
      await this.ensureListening(observation);
      state = this.actor.getSnapshot();
      const candidateId = state.speechCandidate?.candidateId;
      if (!candidateId) throw new Error("Shadow interruption candidate missing");
      await this.dispatch(
        "overlap.classify",
        {
          candidateId,
          classification: "interruption",
          reason: "legacy_interrupted",
        },
        "turn_detector",
        observation.traceId,
      );
      return;
    }
    if (state.generation.status === "active") {
      await this.dispatch(
        "generation.cancel",
        {
          generationId: state.generation.currentId,
          reason: "legacy_interrupted",
        },
        "session",
        observation.traceId,
      );
      return;
    }
    if (state.speechCandidate) {
      await this.dispatch(
        "speech.candidate.end",
        {
          candidateId: state.speechCandidate.candidateId,
          reason: "legacy_interrupted",
        },
        "turn_detector",
        observation.traceId,
      );
    }
  }

  private async ensureIdle(
    observation: LegacyVoiceShadowObservation,
  ): Promise<void> {
    let state = this.actor.getSnapshot();
    if (
      state.playback.status === "playing" &&
      state.playback.utteranceId &&
      state.playback.generationId !== null &&
      state.playback.deviceEpoch !== null
    ) {
      await this.dispatch(
        "playback.stopped",
        {
          utteranceId: state.playback.utteranceId,
          generationId: state.playback.generationId,
          deviceEpoch: state.playback.deviceEpoch,
          highestContiguousSample:
            state.playback.highestAcknowledgedSample,
          ackSequence: state.playback.lastAckSequence + 1,
          chunkSequence: state.playback.chunkSequence as number,
          contentHash: state.playback.contentHash as string,
          confidence: "unknown",
          reason: "legacy_idle",
        },
        "speaker",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
    }
    if (state.generation.status === "active" && state.turn.activeTurnId) {
      await this.dispatch(
        "generation.complete",
        {
          turnId: state.turn.activeTurnId,
          generationId: state.generation.currentId,
        },
        "model",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
    }
    if (
      state.turn.activeTurnId &&
      state.turn.phase !== "completed" &&
      state.turn.phase !== "canceled"
    ) {
      await this.dispatch(
        "turn.complete",
        {
          turnId: state.turn.activeTurnId,
          reason: "legacy_idle",
        },
        "session",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
    }
    if (state.endpointCandidate) {
      await this.dispatch(
        "endpoint.revoke",
        {
          candidateId: state.endpointCandidate.candidateId,
          reason: "legacy_idle",
        },
        "turn_detector",
        observation.traceId,
      );
      state = this.actor.getSnapshot();
    }
    if (state.speechCandidate) {
      await this.dispatch(
        "speech.candidate.end",
        {
          candidateId: state.speechCandidate.candidateId,
          reason: "legacy_idle",
        },
        "turn_detector",
        observation.traceId,
      );
    }
  }

  private async dispatch(
    kind: SessionCommand["kind"],
    payload: SessionCommand["payload"],
    actor: SessionCommand["actor"],
    traceId: string,
  ): Promise<void> {
    this.commandSequence += 1;
    const now = (this.options.now ?? Date.now)();
    const monotonic = Math.max(
      this.lastMonotonicMs,
      (this.options.monotonicNow ?? this.options.now ?? Date.now)(),
    );
    this.lastMonotonicMs = monotonic;
    const command = {
      schemaVersion: 3,
      commandId: `shadow-command-${this.commandSequence}`,
      sessionId: this.options.sessionId,
      traceId: safeTraceId(traceId, this.commandSequence),
      policyVersion: this.options.policyVersion,
      actor,
      kind,
      monotonicMs: monotonic,
      occurredAt: now,
      payload,
    } as SessionCommand;
    const result = await this.actor.dispatch(command);
    if (!result.accepted) {
      throw new Error(`Shadow command rejected: ${result.reason}`);
    }
  }
}

function compareShadowState(
  legacyState: AuthoritativeVoiceState,
  state: SessionProjection,
): VoiceV3ShadowDiagnostic {
  let aligned = false;
  let category = "state_divergence";
  let severity: VoiceV3ShadowDiagnostic["severity"] = "warning";
  switch (legacyState) {
    case "idle":
      aligned =
        state.floor === "none" &&
        state.playback.status !== "playing" &&
        state.generation.status !== "active";
      category = aligned ? "aligned_idle_continuous_capture" : category;
      break;
    case "listening":
      aligned = state.capture === "live" && state.floor === "user";
      category = aligned ? "aligned_listening" : category;
      break;
    case "thinking":
      aligned =
        state.turn.phase === "responding" &&
        state.generation.status === "active";
      category = aligned ? "aligned_thinking" : category;
      break;
    case "executing_tool":
      aligned =
        state.turn.phase === "responding" &&
        state.generation.status === "active";
      category = "action_state_not_yet_projected";
      severity = "info";
      break;
    case "speaking":
      aligned =
        state.playback.status === "playing" &&
        state.floor === "assistant";
      category = aligned ? "aligned_speaking" : category;
      break;
    case "interrupted":
      aligned =
        state.generation.lastCanceledId !== null ||
        state.turn.phase === "canceled";
      category = aligned ? "aligned_interrupted" : category;
      break;
  }
  if (aligned && severity !== "info") severity = "info";
  return {
    kind: "comparison",
    legacyState,
    sessionOffset: state.lastOffset,
    targetLifecycle: state.lifecycle,
    targetTurnPhase: state.turn.phase,
    targetGeneration: state.generation.currentId,
    targetGenerationStatus: state.generation.status,
    targetFloor: state.floor,
    targetPlayback: state.playback.status,
    aligned,
    category,
    severity,
  };
}

function validateObservation(
  observation: LegacyVoiceShadowObservation,
): void {
  if (
    !["idle", "listening", "thinking", "executing_tool", "speaking", "interrupted"].includes(
      observation.state,
    )
  ) {
    throw new Error("Invalid legacy voice state");
  }
  if (
    !Number.isSafeInteger(observation.turnId) ||
    observation.turnId < 0 ||
    !Number.isSafeInteger(observation.generation) ||
    observation.generation < 0
  ) {
    throw new Error("Invalid legacy voice identity");
  }
}

function candidateIdFor(
  observation: LegacyVoiceShadowObservation,
): string {
  return `legacy-candidate-${observation.turnId}-${observation.generation}`;
}

function turnIdFor(observation: LegacyVoiceShadowObservation): string {
  return `legacy-turn-${observation.turnId}`;
}

function revisionIdFor(
  observation: LegacyVoiceShadowObservation,
): string {
  return `legacy-revision-${observation.turnId}-${observation.generation}`;
}

function contentRefFor(
  observation: LegacyVoiceShadowObservation,
): string {
  return `shadow-content-${observation.turnId}-${observation.generation}`;
}

function utteranceIdFor(turnId: string, generationId: number): string {
  return `shadow-utterance-${turnId}-${generationId}`;
}

function modelRequestIdFor(
  observation: LegacyVoiceShadowObservation,
): string {
  return `shadow-model-request-${observation.turnId}-${observation.generation}`;
}

function shadowRoute(
  kind: ProviderRoutePin["kind"],
  scopeId: string,
): ProviderRoutePin {
  return {
    routeId: `shadow-${kind}-route-${scopeId}`,
    pinKey: `shadow-${kind}-pin-${scopeId}`,
    kind,
    providerId: `shadow-${kind}-provider`,
    locality: "local",
    policyHash: createHash("sha256")
      .update(`foxy-v3-shadow:${kind}`)
      .digest("hex"),
  };
}

function safeTraceId(value: string, fallback: number): string {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
    ? value
    : `shadow-trace-${fallback}`;
}
