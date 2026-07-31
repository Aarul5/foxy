import { createHash } from "crypto";
import type Database from "better-sqlite3";
import type {
  VoiceV3AcousticEvidence,
  VoiceV3PlaybackAcknowledgement,
} from "../../../shared/voice-orchestration";
import {
  EffectSupervisor,
  type EffectRunContext,
  type SessionEffectRunner,
} from "./effect-supervisor";
import { SqliteSessionEventStore } from "./event-store";
import type { SessionCommand } from "./commands";
import { SessionActor } from "./session-actor";
import type { SessionProjection } from "./state";
import type { StoredSessionEvent } from "./events";
import {
  createProviderEffectRunner,
  type ProviderEffectInput,
  type ProviderEffectPort,
} from "./provider-effects";
import {
  toSemanticAcousticFrame,
} from "../voice/turn/acoustic-evidence";
import {
  BaselineSemanticTurnDetector,
} from "../voice/turn/baseline-semantic-turn-detector";
import {
  IntentAdjudicator,
  type CommittedTurnIntentEvidence,
} from "../voice/turn/intent-adjudicator";
import {
  OverlapClassifier,
  type OverlapDecision,
} from "../voice/turn/overlap-classifier";
import type {
  SemanticTranscriptRevision,
  SemanticTurnSignal,
} from "../voice/turn/semantic-turn-detector";
import {
  buildPlaybackReconciliation,
  deterministicHeardContentReferences,
  type HeardContentReferenceStore,
} from "./heard-state";
import {
  FINAL_PLAYBACK_ACK_TIMEOUT_MS,
  FinalPlaybackAckBarrier,
} from "./interruption-recovery";

export interface VoiceV3ContinuousTranscriptObservation {
  revision: SemanticTranscriptRevision;
  transcript: string;
  foregroundInteraction: boolean;
  continuationObserved: boolean;
  nonLexical: boolean;
  backchannelAcousticConfidence?: number;
  prosodyContinuationConfidence?: number;
  renderCorrelation?: number;
  clippingRate?: number;
  recentAssistantPromptMs?: number;
}

export interface VoiceV3LiveTranscriptWindow {
  transcript: string;
  durationMs: number;
  duringAssistantSpeech: boolean;
  foregroundInteraction?: boolean;
  continuationObserved?: boolean;
  nonLexical?: boolean;
  backchannelAcousticConfidence?: number;
  prosodyContinuationConfidence?: number;
  renderCorrelation?: number;
  clippingRate?: number;
  directedSpeechConfidence?: number;
  explicitCommandConfidence?: number;
  language?: string;
  occurredAtMs?: number;
}

export interface VoiceV3LiveTurn {
  sessionId: string;
  turnId: string;
  generationId: number;
  candidateId: string;
  transcript: string;
  traceId: string;
}

export interface VoiceV3LiveTurnDecision {
  candidateId: string;
  transcript: string;
  classification: "conversation" | "control" | "backchannel" | "ignore";
  actionPermission: "forbidden" | "candidate_only";
  overlap: boolean;
  reason: string;
}

export type VoiceV3PlaybackLifecycleEvent =
  | { type: "started"; occurredAtMs: number }
  | { type: "completed"; occurredAtMs: number }
  | { type: "flushed"; occurredAtMs: number };

export interface VoiceV3ContinuousDiagnostic {
  kind: "semantic_signal" | "intent_decision" | "error";
  sessionId: string;
  sessionOffset: number;
  candidateId?: string;
  signal?: SemanticTurnSignal["kind"];
  classification?: string;
  actionPermission?: string;
  category: string;
}

export interface VoiceV3ContinuousRuntimeOptions {
  dbPath: string;
  sessionId: string;
  policyVersion: string;
  now?: () => number;
  monotonicNow?: () => number;
  createId?: () => string;
  heardContentReferences?: HeardContentReferenceStore;
  effectRunners?: Iterable<SessionEffectRunner>;
  executeConversationTurn?: (
    turn: VoiceV3LiveTurn,
    context: EffectRunContext,
  ) => Promise<{ resultRef?: string } | void>;
  onTurnDecision?: (
    decision: VoiceV3LiveTurnDecision,
  ) => void | Promise<void>;
  onDiagnostic?: (diagnostic: VoiceV3ContinuousDiagnostic) => void;
  onSessionEvent?: (
    event: StoredSessionEvent,
    state: SessionProjection,
  ) => void | Promise<void>;
}

/**
 * Default-off continuous semantic runtime. It makes VAD/endpoint/intent
 * decisions through the durable actor while all device/provider effects remain
 * disabled. W07 can attach provider runners after these contracts are proven.
 */
export class VoiceV3ContinuousRuntime {
  private commandSequence = 0;
  private lastMonotonicMs = 0;
  private chain: Promise<void> = Promise.resolve();
  private closing = false;
  private lastMediaEpoch: number | null = null;
  private lastDeviceEpoch: number | null = null;
  private lastSourceSampleEnd = 0;
  private transcriptWindowSequence = 0;
  private readonly contentByRef = new Map<string, string>();
  private readonly detector: BaselineSemanticTurnDetector;
  private readonly adjudicator = new IntentAdjudicator();
  private readonly overlapClassifier = new OverlapClassifier();
  private readonly finalPlaybackAck = new FinalPlaybackAckBarrier();
  private finalPlaybackAckTimer:
    | ReturnType<typeof setTimeout>
    | undefined;
  private readonly transcripts = new Map<
    string,
    VoiceV3ContinuousTranscriptObservation
  >();

  private constructor(
    private readonly options: VoiceV3ContinuousRuntimeOptions,
    private readonly db: Database.Database,
    private readonly supervisor: EffectSupervisor,
    private readonly actor: SessionActor,
  ) {
    let candidateSequence = 0;
    this.detector = new BaselineSemanticTurnDetector(
      options.createId ??
        (() => `candidate-${++candidateSequence}`),
    );
  }

  static async open(
    options: VoiceV3ContinuousRuntimeOptions,
  ): Promise<VoiceV3ContinuousRuntime> {
    const { openAgentDb } = require("../db") as typeof import("../db");
    const opened = openAgentDb(options.dbPath);
    try {
      return await VoiceV3ContinuousRuntime.attach(options, opened.db);
    } catch (error) {
      opened.db.close();
      throw error;
    }
  }

  static async attach(
    options: VoiceV3ContinuousRuntimeOptions,
    db: Database.Database,
  ): Promise<VoiceV3ContinuousRuntime> {
    const store = new SqliteSessionEventStore(db);
    const supervisor = new EffectSupervisor({
      store,
      runners: options.effectRunners,
      now: options.now,
    });
    const actor = await SessionActor.create({
      sessionId: options.sessionId,
      policyVersion: options.policyVersion,
      policySnapshotId: options.policyVersion,
      store,
      effects: supervisor,
      effectMode: options.executeConversationTurn ? "enabled" : "disabled",
      now: options.now,
      publish: options.onSessionEvent,
    });
    const runtime = new VoiceV3ContinuousRuntime(
      options,
      db,
      supervisor,
      actor,
    );
    if (options.executeConversationTurn) {
      supervisor.register(runtime.createModelEffectRunner());
    }
    await runtime.dispatch(
      "session.open",
      {
        privacyMode: "engaged",
        listeningMode: "continuous",
        policySnapshotId: options.policyVersion,
      },
      "system",
      "continuous-open",
    );
    return runtime;
  }

  observeAcoustic(evidence: VoiceV3AcousticEvidence): Promise<void> {
    return this.enqueue(async () => {
      if (evidence.sessionId !== this.options.sessionId) {
        throw new Error("continuous acoustic session mismatch");
      }
      await this.reconcileMediaIdentity(evidence);
      if (this.actor.getSnapshot().capture !== "live") {
        await this.dispatch(
          "capture.started",
          {
            deviceEpoch: evidence.deviceEpoch,
            sourceSample: evidence.sourceSampleStart,
          },
          "renderer",
          `acoustic-${evidence.mediaEpoch}-${evidence.sourceSampleStart}`,
        );
      }
      await this.applySignals(
        this.detector.observeFrame(toSemanticAcousticFrame(evidence)),
        `acoustic-${evidence.mediaEpoch}-${evidence.sourceSampleStart}`,
      );
      this.lastSourceSampleEnd = evidence.sourceSampleEnd;
    });
  }

  observeTranscript(
    observation: VoiceV3ContinuousTranscriptObservation,
  ): Promise<void> {
    return this.enqueue(async () => {
      validateTranscriptObservation(observation);
      this.transcripts.set(observation.revision.candidateId, {
        ...observation,
        revision: { ...observation.revision },
      });
      await this.applySignals(
        this.detector.observeTranscript(observation.revision),
        `transcript-${observation.revision.revisionId}`,
      );
    });
  }

  /**
   * Commits a bounded transcript window from the engaged continuous listener.
   * Wake words are intentionally not consulted. The semantic actor decides
   * whether this is conversation, control, a backchannel, or ambient speech.
   */
  observeTranscriptWindow(
    window: VoiceV3LiveTranscriptWindow,
  ): Promise<void> {
    return this.enqueue(async () => {
      validateLiveTranscriptWindow(window);
      const transcript = window.transcript.trim();
      if (!transcript) return;
      const sequence = ++this.transcriptWindowSequence;
      let candidateId = this.detector.snapshot().candidateId;
      const syntheticCandidate = !candidateId;
      if (!candidateId) {
        candidateId = `live-candidate-${sequence}`;
        await this.dispatch(
          "speech.candidate.start",
          {
            candidateId,
            deviceEpoch: this.lastDeviceEpoch ?? 0,
            sourceSample: this.lastSourceSampleEnd,
            echoRisk: window.duringAssistantSpeech ? "uncertain" : "low",
          },
          "vad",
          `live-window-${sequence}`,
        );
        await this.dispatch(
          "endpoint.candidate",
          { candidateId, confidence: 1 },
          "turn_detector",
          `live-window-${sequence}`,
        );
      }
      const revisionId = `live-revision-${sequence}`;
      const contentRef = `live-content-${sequence}`;
      const nonLexical =
        window.nonLexical ?? isNonLexicalBackchannel(transcript);
      const observation: VoiceV3ContinuousTranscriptObservation = {
        revision: {
          candidateId,
          revisionId,
          contentRef,
          stability: 1,
          incompletePhrase: false,
          final: true,
          directedSpeechConfidence:
            window.directedSpeechConfidence ?? 0.9,
          explicitCommandConfidence:
            window.explicitCommandConfidence ??
            explicitCommandConfidence(transcript),
          ...(window.language ? { language: window.language } : {}),
        },
        transcript,
        foregroundInteraction: window.foregroundInteraction ?? true,
        continuationObserved:
          window.continuationObserved ??
          (window.duringAssistantSpeech && window.durationMs >= 1_000),
        nonLexical,
        backchannelAcousticConfidence:
          window.backchannelAcousticConfidence ??
          (isBackchannel(transcript) ? 0.9 : nonLexical ? 0.8 : 0),
        prosodyContinuationConfidence:
          window.prosodyContinuationConfidence ??
          (window.durationMs >= 1_000 ? 0.8 : 0.2),
        renderCorrelation: window.renderCorrelation ?? 0,
        clippingRate: window.clippingRate ?? 0,
        ...(window.duringAssistantSpeech
          ? { recentAssistantPromptMs: 0 }
          : {}),
      };
      this.transcripts.set(candidateId, observation);
      this.contentByRef.set(contentRef, transcript);
      if (syntheticCandidate) {
        await this.commitTurn(
          {
            kind: "endpoint_committed",
            candidateId,
            transcriptRevisionId: revisionId,
            contentRef,
            reason: "manual",
            speechDurationMs: window.durationMs,
            overlap: window.duringAssistantSpeech,
          },
          `live-window-${sequence}`,
        );
        return;
      }
      await this.applySignals(
        this.detector.observeTranscript(observation.revision),
        `live-window-${sequence}`,
      );
      if (
        this.transcripts.has(candidateId) &&
        this.detector.snapshot().candidateId === candidateId
      ) {
        await this.applySignals(
          this.detector.manualCommit(candidateId),
          `live-window-${sequence}:commit`,
        );
      }
      if (this.transcripts.has(candidateId)) {
        this.transcripts.delete(candidateId);
        this.contentByRef.delete(contentRef);
        this.diagnostic("error", {
          candidateId,
          category: "live_transcript_not_committed",
        });
      }
    });
  }

  observePlaybackLifecycle(
    event: VoiceV3PlaybackLifecycleEvent,
  ): Promise<void> {
    return this.enqueue(async () => {
      if (event.type !== "completed") return;
      const state = this.actor.getSnapshot();
      if (
        state.generation.status !== "active" ||
        !state.turn.activeTurnId
      ) {
        return;
      }
      await this.dispatch(
        "generation.complete",
        {
          turnId: state.turn.activeTurnId,
          generationId: state.generation.currentId,
        },
        "session",
        `playback-complete-${event.occurredAtMs}`,
      );
      await this.dispatch(
        "turn.complete",
        {
          turnId: state.turn.activeTurnId,
          reason: "playback_completed",
        },
        "session",
        `turn-complete-${event.occurredAtMs}`,
      );
    });
  }

  observePlaybackAcknowledgement(
    acknowledgement: VoiceV3PlaybackAcknowledgement,
  ): Promise<void> {
    return this.enqueue(async () => {
      if (acknowledgement.sessionId !== this.options.sessionId) {
        throw new Error("continuous playback session mismatch");
      }
      const state = this.actor.getSnapshot();
      const planned =
        state.plannedUtterances[acknowledgement.utteranceId];
      if (
        !planned ||
        planned.turnId !== acknowledgement.turnId ||
        planned.generationId !== acknowledgement.generationId
      ) {
        throw new Error("continuous playback utterance mismatch");
      }
      if (
        acknowledgement.type === "stopped" &&
        state.playback.status === "stopped" &&
        state.playback.utteranceId === acknowledgement.utteranceId &&
        state.playback.generationId === acknowledgement.generationId
      ) {
        this.finalPlaybackAck.acknowledge(acknowledgement);
        this.clearFinalPlaybackAckTimer();
        this.diagnostic("intent_decision", {
          category: "late_final_playback_ack_after_repair",
          classification: "ignored_conservatively",
          actionPermission: "forbidden",
        });
        return;
      }
      const common = {
        utteranceId: acknowledgement.utteranceId,
        generationId: acknowledgement.generationId,
        deviceEpoch: acknowledgement.deviceEpoch,
        ackSequence: acknowledgement.acknowledgementSequence,
        chunkSequence: acknowledgement.chunkSequence,
        contentHash: acknowledgement.contentHash,
        confidence: acknowledgement.confidence,
      };
      if (acknowledgement.type === "started") {
        await this.dispatch(
          "playback.started",
          {
            ...common,
            sourceSample: acknowledgement.highestContiguousSample,
          },
          "speaker",
          acknowledgement.acknowledgementId,
        );
        return;
      }
      if (acknowledgement.type === "progress") {
        await this.dispatch(
          "playback.progress",
          {
            ...common,
            highestContiguousSample:
              acknowledgement.highestContiguousSample,
          },
          "speaker",
          acknowledgement.acknowledgementId,
        );
        return;
      }
      await this.dispatch(
        "playback.stopped",
        {
          ...common,
          highestContiguousSample:
            acknowledgement.highestContiguousSample,
          reason: acknowledgement.reason ?? "unknown",
        },
        "speaker",
        acknowledgement.acknowledgementId,
      );
      if (
        this.finalPlaybackAck.acknowledge(acknowledgement)
      ) {
        this.clearFinalPlaybackAckTimer();
      }
      const repaired = await buildPlaybackReconciliation(
        this.actor.getSnapshot(),
        acknowledgement.utteranceId,
        acknowledgement.reason ?? "unknown",
        this.options.heardContentReferences ??
          deterministicHeardContentReferences,
      );
      await this.dispatch(
        "playback.reconcile",
        repaired,
        "session",
        `${acknowledgement.acknowledgementId}:repair`,
      );
    });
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
    this.clearFinalPlaybackAckTimer();
    this.finalPlaybackAck.clear();
    await this.chain;
    await this.applySignals(this.detector.reset(), "continuous-dispose");
    const state = this.actor.getSnapshot();
    if (state.lifecycle === "open" || state.lifecycle === "recovering") {
      await this.dispatch(
        "session.close",
        { reason: "continuous_runtime_disabled" },
        "system",
        "continuous-close",
      );
      await this.dispatch(
        "session.closed",
        { reason: "continuous_runtime_disabled" },
        "system",
        "continuous-closed",
      );
    }
    await this.actor.drain();
    await this.actor.dispose();
    await this.supervisor.dispose();
    this.transcripts.clear();
    this.contentByRef.clear();
    this.db.close();
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    if (this.closing) {
      return Promise.reject(new Error("V3 continuous runtime is closing"));
    }
    const operation = this.chain.then(work);
    this.chain = operation.then(
      () => undefined,
      (error) => {
        this.diagnostic("error", {
          category:
            error instanceof Error
              ? error.message.slice(0, 120)
              : "unknown_semantic_error",
        });
      },
    );
    return operation;
  }

  private async reconcileMediaIdentity(
    evidence: VoiceV3AcousticEvidence,
  ): Promise<void> {
    const changed =
      this.lastMediaEpoch !== evidence.mediaEpoch ||
      this.lastDeviceEpoch !== evidence.deviceEpoch;
    if (changed) {
      await this.applySignals(
        this.detector.reset(),
        `media-reset-${evidence.mediaEpoch}-${evidence.deviceEpoch}`,
      );
      this.lastMediaEpoch = evidence.mediaEpoch;
      this.lastDeviceEpoch = evidence.deviceEpoch;
      this.lastSourceSampleEnd = evidence.sourceSampleStart;
      return;
    }
    if (evidence.sourceSampleStart < this.lastSourceSampleEnd) {
      throw new Error("stale semantic acoustic evidence");
    }
  }

  private async applySignals(
    signals: SemanticTurnSignal[],
    traceId: string,
  ): Promise<void> {
    for (const signal of signals) {
      this.diagnostic("semantic_signal", {
        candidateId: signal.candidateId,
        signal: signal.kind,
        category:
          "reason" in signal ? String(signal.reason) : signal.kind,
      });
      switch (signal.kind) {
        case "speech_candidate_started":
          await this.dispatch(
            "speech.candidate.start",
            {
              candidateId: signal.candidateId,
              deviceEpoch: signal.deviceEpoch,
              sourceSample: signal.sourceSample,
              echoRisk: signal.echoRisk,
            },
            "vad",
            traceId,
          );
          break;
        case "endpoint_candidate":
          await this.dispatch(
            "endpoint.candidate",
            {
              candidateId: signal.candidateId,
              ...(signal.transcriptRevisionId
                ? {
                    transcriptRevisionId:
                      signal.transcriptRevisionId,
                  }
                : {}),
              confidence: signal.confidence,
            },
            "turn_detector",
            traceId,
          );
          break;
        case "endpoint_revoked":
          await this.dispatch(
            "endpoint.revoke",
            {
              candidateId: signal.candidateId,
              reason: signal.reason,
            },
            "turn_detector",
            traceId,
          );
          break;
        case "endpoint_committed":
          await this.commitTurn(signal, traceId);
          break;
        case "candidate_discarded":
          await this.discardCandidate(signal, traceId);
          break;
      }
    }
  }

  private async commitTurn(
    signal: Extract<SemanticTurnSignal, { kind: "endpoint_committed" }>,
    traceId: string,
  ): Promise<void> {
    let state = this.actor.getSnapshot();
    const transcript = this.transcripts.get(signal.candidateId);
    if (!transcript) {
      throw new Error("committed semantic turn lacks transcript evidence");
    }
    if (!state.endpointCandidate) {
      await this.dispatch(
        "endpoint.candidate",
        {
          candidateId: signal.candidateId,
          transcriptRevisionId: signal.transcriptRevisionId,
          confidence: 1,
        },
        "turn_detector",
        traceId,
      );
      state = this.actor.getSnapshot();
    }
    if (signal.overlap) {
      const overlap = this.overlapClassifier.classify({
        candidateId: signal.candidateId,
        transcript: transcript.transcript,
        transcriptStable:
          transcript.revision.final ||
          transcript.revision.stability >= 0.85,
        speechDurationMs: signal.speechDurationMs,
        continuationObserved: transcript.continuationObserved,
        nonLexical: transcript.nonLexical,
        echoRisk:
          (transcript.renderCorrelation ?? 0) >= 0.82
            ? "high"
            : "low",
        renderCorrelation: transcript.renderCorrelation ?? 0,
        clippingRate: transcript.clippingRate ?? 0,
        backchannelAcousticConfidence:
          transcript.backchannelAcousticConfidence ??
          (transcript.nonLexical ? 0.75 : 0),
        prosodyContinuationConfidence:
          transcript.prosodyContinuationConfidence ?? 0,
        directedSpeechConfidence:
          transcript.revision.directedSpeechConfidence,
        language: transcript.revision.language,
      });
      if (
        overlap.classification === "interruption" &&
        state.playback.status === "playing"
      ) {
        this.finalPlaybackAck.arm(
          state,
          (this.options.now ?? Date.now)(),
          overlap.mode === "stop"
            ? "deterministic_stop"
            : "confirmed_interruption",
        );
      }
      await this.dispatchOverlap(
        signal.candidateId,
        overlap,
        traceId,
      );
      this.diagnostic("intent_decision", {
        candidateId: signal.candidateId,
        classification: overlap.classification,
        actionPermission: "forbidden",
        category: overlap.reason,
      });
      if (overlap.classification === "interruption") {
        this.scheduleFinalPlaybackAckTimeout();
        state = this.actor.getSnapshot();
      } else {
        if (overlap.classification === "uncertain") {
          state = this.actor.getSnapshot();
          if (
            state.endpointCandidate?.candidateId === signal.candidateId
          ) {
            await this.dispatch(
              "endpoint.revoke",
              {
                candidateId: signal.candidateId,
                reason: "uncertain_overlap",
              },
              "turn_detector",
              traceId,
            );
          }
          if (
            this.actor.getSnapshot().speechCandidate?.candidateId ===
            signal.candidateId
          ) {
            await this.dispatch(
              "speech.candidate.end",
              {
                candidateId: signal.candidateId,
                reason: "uncertain_overlap_timeout",
              },
              "turn_detector",
              traceId,
            );
          }
        }
        state = this.actor.getSnapshot();
        if (
          state.endpointCandidate?.candidateId === signal.candidateId
        ) {
          await this.dispatch(
            "endpoint.revoke",
            {
              candidateId: signal.candidateId,
              reason: `${overlap.classification}_overlap`,
            },
            "turn_detector",
            traceId,
          );
        }
        if (
          this.actor.getSnapshot().speechCandidate?.candidateId ===
          signal.candidateId
        ) {
          await this.dispatch(
            "speech.candidate.end",
            {
              candidateId: signal.candidateId,
              reason: `${overlap.classification}_overlap`,
            },
            "turn_detector",
            traceId,
          );
        }
        this.transcripts.delete(signal.candidateId);
        this.contentByRef.delete(signal.contentRef);
        return;
      }
    }
    const turnId = `turn-${signal.candidateId}`;
    await this.dispatch(
      "endpoint.commit",
      {
        candidateId: signal.candidateId,
        turnId,
        transcriptRevisionId: signal.transcriptRevisionId,
        contentRef: signal.contentRef,
      },
      "turn_detector",
      traceId,
    );
    const decision = this.adjudicator.adjudicate({
      decisionId: `decision-${signal.candidateId}`,
      committed: true,
      transcript: transcript.transcript,
      transcriptStable:
        transcript.revision.final ||
        transcript.revision.stability >= 0.85,
      overlap: signal.overlap,
      speechDurationMs: signal.speechDurationMs,
      continuationObserved: transcript.continuationObserved,
      nonLexical: transcript.nonLexical,
      backchannelAcousticConfidence:
        transcript.backchannelAcousticConfidence ??
        (transcript.nonLexical ? 0.75 : 0),
      echoRisk: state.speechCandidate?.overlap
        ? "uncertain"
        : "low",
      engagedSession: true,
      foregroundInteraction: transcript.foregroundInteraction,
      recentAssistantPromptMs: transcript.recentAssistantPromptMs,
      directedSpeechConfidence:
        transcript.revision.directedSpeechConfidence,
      explicitCommandConfidence:
        transcript.revision.explicitCommandConfidence,
      language: transcript.revision.language,
    } satisfies CommittedTurnIntentEvidence);
    await this.dispatch(
      "intent.adjudicate",
      {
        turnId,
        ...decision,
      },
      "turn_detector",
      traceId,
    );
    this.transcripts.delete(signal.candidateId);
    await this.options.onTurnDecision?.({
      candidateId: signal.candidateId,
      transcript: transcript.transcript,
      classification: decision.classification,
      actionPermission: decision.actionPermission,
      overlap: signal.overlap,
      reason: decision.reason,
    });
    this.diagnostic("intent_decision", {
      candidateId: signal.candidateId,
      classification: decision.classification,
      actionPermission: decision.actionPermission,
      category: decision.reason,
    });
    if (
      decision.classification === "conversation" &&
      this.options.executeConversationTurn
    ) {
      await this.dispatch(
        "generation.start",
        {
          turnId,
          requestId: `model-request-${signal.candidateId}`,
          contextRef: signal.contentRef,
          route: {
            routeId: `model-route-${signal.candidateId}`,
            pinKey: `model-pin-${signal.candidateId}`,
            kind: "model",
            providerId: "foxy-live-model",
            locality: "local",
            policyHash: createHash("sha256")
              .update(this.options.policyVersion)
              .digest("hex"),
          },
        },
        "session",
        traceId,
      );
    } else {
      this.contentByRef.delete(signal.contentRef);
    }
  }

  private async dispatchOverlap(
    candidateId: string,
    decision: OverlapDecision,
    traceId: string,
  ): Promise<void> {
    await this.dispatch(
      "overlap.classify",
      {
        candidateId,
        classification: decision.classification,
        confidence: decision.confidence,
        reason: decision.reason,
        ...(decision.mode ? { mode: decision.mode } : {}),
        evidenceVersion: decision.evidenceVersion,
      },
      "turn_detector",
      traceId,
    );
  }

  private createModelEffectRunner(): SessionEffectRunner {
    type ModelInput = Extract<
      ProviderEffectInput,
      { kind: "provider.model.start" }
    >;
    const port: ProviderEffectPort<ModelInput> = {
      kind: "provider.model.start",
      execute: async (input, context, emit) => {
        const transcript = this.contentByRef.get(input.contextRef);
        if (!transcript) {
          throw new Error("V3 live model context unavailable");
        }
        const result = await this.options.executeConversationTurn?.(
          {
            sessionId: this.options.sessionId,
            turnId: input.turnId,
            generationId: input.generationId,
            candidateId: input.turnId.replace(/^turn-/, ""),
            transcript,
            traceId: input.requestId,
          },
          context,
        );
        if (context.signal.aborted) {
          return { outcomeCategory: "aborted" };
        }
        const resultRef =
          result?.resultRef ?? `model-result-${input.generationId}`;
        await emit({
          schemaVersion: 3,
          requestId: input.requestId,
          routeId: input.routeId,
          outputKind: "model_final",
          sequence: 0,
          resultRef,
          final: true,
        });
        this.contentByRef.delete(input.contextRef);
        return { outcomeCategory: "completed", resultRef };
      },
    };
    return createProviderEffectRunner(port, {
      currentGenerationId: () =>
        this.actor.getSnapshot().generation.currentId,
      deliver: (output) =>
        this.dispatch(
          "provider.output",
          output,
          "model",
          `provider-output-${output.requestId}-${output.sequence}`,
        ),
      onQuarantined: (_output, reason) =>
        this.diagnostic("error", {
          category: `provider_output_${reason}`,
        }),
    });
  }

  private scheduleFinalPlaybackAckTimeout(): void {
    this.clearFinalPlaybackAckTimer();
    const deadline = this.finalPlaybackAck.deadlineAtMs();
    if (deadline === undefined) return;
    const delay = Math.max(
      0,
      Math.min(
        FINAL_PLAYBACK_ACK_TIMEOUT_MS,
        deadline - (this.options.now ?? Date.now)(),
      ),
    );
    this.finalPlaybackAckTimer = setTimeout(() => {
      this.finalPlaybackAckTimer = undefined;
      void this.enqueue(() => this.expireFinalPlaybackAck()).catch(
        () => undefined,
      );
    }, delay);
  }

  private clearFinalPlaybackAckTimer(): void {
    if (this.finalPlaybackAckTimer !== undefined) {
      clearTimeout(this.finalPlaybackAckTimer);
      this.finalPlaybackAckTimer = undefined;
    }
  }

  private async expireFinalPlaybackAck(): Promise<void> {
    const payload = this.finalPlaybackAck.expire(
      (this.options.now ?? Date.now)(),
    );
    if (!payload) return;
    const state = this.actor.getSnapshot();
    if (
      state.playback.status !== "playing" ||
      state.playback.utteranceId !== payload.utteranceId ||
      state.playback.generationId !== payload.generationId
    ) {
      return;
    }
    const traceId = `playback-timeout-${payload.utteranceId}`;
    await this.dispatch(
      "playback.stopped",
      payload,
      "recovery",
      traceId,
    );
    const repaired = await buildPlaybackReconciliation(
      this.actor.getSnapshot(),
      payload.utteranceId,
      payload.reason,
      this.options.heardContentReferences ??
        deterministicHeardContentReferences,
    );
    await this.dispatch(
      "playback.reconcile",
      repaired,
      "recovery",
      `${traceId}:repair`,
    );
    this.diagnostic("intent_decision", {
      category: "final_playback_ack_timeout",
      classification: "recovered_conservatively",
      actionPermission: "forbidden",
    });
  }

  private async discardCandidate(
    signal: Extract<SemanticTurnSignal, { kind: "candidate_discarded" }>,
    traceId: string,
  ): Promise<void> {
    let state = this.actor.getSnapshot();
    if (
      state.endpointCandidate?.candidateId === signal.candidateId
    ) {
      await this.dispatch(
        "endpoint.revoke",
        {
          candidateId: signal.candidateId,
          reason: signal.reason,
        },
        "turn_detector",
        traceId,
      );
      state = this.actor.getSnapshot();
    }
    if (state.speechCandidate?.candidateId === signal.candidateId) {
      await this.dispatch(
        "speech.candidate.end",
        {
          candidateId: signal.candidateId,
          reason: signal.reason,
        },
        "turn_detector",
        traceId,
      );
    }
    this.transcripts.delete(signal.candidateId);
  }

  private async dispatch(
    kind: SessionCommand["kind"],
    payload: SessionCommand["payload"],
    actor: SessionCommand["actor"],
    traceId: string,
  ): Promise<void> {
    const now = (this.options.now ?? Date.now)();
    const monotonic = Math.max(
      this.lastMonotonicMs,
      (this.options.monotonicNow ?? this.options.now ?? Date.now)(),
    );
    this.lastMonotonicMs = monotonic;
    const command = {
      schemaVersion: 3,
      commandId: `continuous-command-${++this.commandSequence}`,
      sessionId: this.options.sessionId,
      traceId: safeId(traceId, this.commandSequence),
      policyVersion: this.options.policyVersion,
      actor,
      kind,
      monotonicMs: monotonic,
      occurredAt: now,
      payload,
    } as SessionCommand;
    const result = await this.actor.dispatch(command);
    if (!result.accepted) {
      throw new Error(`Continuous command rejected: ${result.reason}`);
    }
  }

  private diagnostic(
    kind: VoiceV3ContinuousDiagnostic["kind"],
    value: Omit<
      VoiceV3ContinuousDiagnostic,
      "kind" | "sessionId" | "sessionOffset"
    >,
  ): void {
    this.options.onDiagnostic?.({
      kind,
      sessionId: this.options.sessionId,
      sessionOffset: this.actor.getSnapshot().lastOffset,
      ...value,
    });
  }
}

function validateTranscriptObservation(
  observation: VoiceV3ContinuousTranscriptObservation,
): void {
  if (
    !observation ||
    typeof observation.transcript !== "string" ||
    observation.transcript.length > 16_000 ||
    typeof observation.foregroundInteraction !== "boolean" ||
    typeof observation.continuationObserved !== "boolean" ||
    typeof observation.nonLexical !== "boolean" ||
    !optionalProbability(observation.backchannelAcousticConfidence) ||
    !optionalProbability(observation.prosodyContinuationConfidence) ||
    !optionalProbability(observation.renderCorrelation) ||
    !optionalProbability(observation.clippingRate)
  ) {
    throw new Error("Invalid continuous transcript observation");
  }
}

function validateLiveTranscriptWindow(
  window: VoiceV3LiveTranscriptWindow,
): void {
  if (
    !window ||
    typeof window.transcript !== "string" ||
    window.transcript.length > 16_000 ||
    !Number.isFinite(window.durationMs) ||
    window.durationMs < 200 ||
    window.durationMs > 120_000 ||
    typeof window.duringAssistantSpeech !== "boolean" ||
    (window.foregroundInteraction !== undefined &&
      typeof window.foregroundInteraction !== "boolean") ||
    !optionalProbability(window.backchannelAcousticConfidence) ||
    !optionalProbability(window.prosodyContinuationConfidence) ||
    !optionalProbability(window.renderCorrelation) ||
    !optionalProbability(window.clippingRate) ||
    !optionalProbability(window.directedSpeechConfidence) ||
    !optionalProbability(window.explicitCommandConfidence)
  ) {
    throw new Error("Invalid V3 live transcript window");
  }
}

function normalizeTranscript(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isBackchannel(value: string): boolean {
  return new Set([
    "mm hm",
    "mhm",
    "uh huh",
    "yeah",
    "yep",
    "right",
    "okay",
    "ok",
  ]).has(normalizeTranscript(value));
}

function isNonLexicalBackchannel(value: string): boolean {
  return new Set(["mm", "mmm", "mhm", "uh huh", "hm", "hmm"]).has(
    normalizeTranscript(value),
  );
}

function explicitCommandConfidence(value: string): number {
  const normalized = normalizeTranscript(value);
  return /^(stop|cancel|mute|send|open|close|create|delete|run|search|find|show|tell|give|check)\b/u.test(
    normalized,
  )
    ? 0.9
    : 0.55;
}

function optionalProbability(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 1)
  );
}

function safeId(value: string, fallback: number): string {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
    ? value
    : `continuous-trace-${fallback}`;
}
