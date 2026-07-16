import { randomUUID } from "crypto";
import {
  rendererVoiceState,
  type VoiceStateSnapshot,
} from "../../../../shared/voice-orchestration";
import { matchStop } from "../intents";
import { VoiceEventBus } from "./event-bus";
import {
  VoiceEventFactory,
  type VoiceEvent,
  type VoiceEventKind,
  type VoiceEventPayload,
  type VoiceEventPrivacy,
  type VoiceEventProducer,
} from "./events";
import { reduceVoiceEvent, type VoiceEffect } from "./reducer";
import { initialVoiceDialogueState, type VoiceDialogueState } from "./state";
import { TurnCancellationTree } from "./turn-cancellation";

export interface ConversationManagerOptions {
  sessionId: string;
  now?: () => number;
  monotonicNow?: () => number;
  traceIdFactory?: () => string;
  eventIdFactory?: () => string;
  onStateChanged?: (snapshot: VoiceStateSnapshot) => void;
  onFlushPlayback?: (request: {
    preserveCapture: boolean;
    reason: string;
  }) => void;
  onStateViolation?: (snapshot: VoiceStateSnapshot, eventKind: string) => void;
  playbackStartTimeoutMs?: number;
}

export interface LegacyTurnOptions {
  outOfBand?: boolean;
}

/** Main-process session actor. Provider/device I/O remains effect callbacks. */
export class ConversationManager {
  private readonly bus: VoiceEventBus;
  private readonly factory: VoiceEventFactory;
  private readonly cancellation: TurnCancellationTree;
  private state: VoiceDialogueState;
  private commandChain: Promise<void> = Promise.resolve();
  private turnSequence = 0;
  private speechPlannedForTurn = false;
  private playbackStartedForTurn = false;
  private playbackStartTimer: ReturnType<typeof setTimeout> | null = null;
  private capturePrimed = false;
  private disposed = false;
  private readonly now: () => number;
  private readonly traceIdFactory: () => string;

  constructor(private readonly options: ConversationManagerOptions) {
    this.now = options.now ?? Date.now;
    this.traceIdFactory = options.traceIdFactory ?? randomUUID;
    this.state = initialVoiceDialogueState(options.sessionId, "idle", this.now());
    this.cancellation = new TurnCancellationTree(options.sessionId);
    this.factory = new VoiceEventFactory({
      sessionId: options.sessionId,
      traceId: "idle",
      monotonicNow: options.monotonicNow ?? this.now,
      wallNow: () => new Date(this.now()),
      idFactory: options.eventIdFactory,
    });
    this.bus = new VoiceEventBus();
    this.bus.subscribe(
      async (event) => {
        const result = reduceVoiceEvent(this.state, event);
        this.state = result.state;
        for (const effect of result.effects) this.applyEffect(effect, event);
      },
      { id: `conversation-manager:${options.sessionId}`, maxQueue: 256 },
    );
  }

  getSnapshot(): VoiceStateSnapshot {
    return {
      state: this.state.value,
      rendererState: rendererVoiceState(this.state.value),
      traceId: this.state.traceId,
      sessionId: this.state.sessionId,
      turnId: this.state.turnId,
      generation: this.state.generation,
      enteredAtMs: this.state.enteredAtMs,
      invalidTransitionCount: this.state.invalidTransitionCount,
    };
  }

  getCancellationTree(): TurnCancellationTree {
    return this.cancellation;
  }

  async runLegacyTurn(
    text: string,
    options: LegacyTurnOptions | undefined,
    run: () => Promise<void>,
  ): Promise<void> {
    if (matchStop(text)) {
      await this.interrupt("spoken-stop");
      await run();
      await this.cancel("spoken-stop");
      return;
    }
    await this.beginFinalizedTurn(text, options);
    try {
      await run();
      await this.responseCompleted();
    } catch (error) {
      await this.modelFailed();
      throw error;
    }
  }

  beginFinalizedTurn(text: string, options?: LegacyTurnOptions): Promise<void> {
    return this.command(async () => {
      if (this.state.value !== "listening" || !this.capturePrimed) {
        await this.startListeningTurn(undefined, options);
      }
      this.capturePrimed = false;
      await this.dispatch("transcript.final", "stt", "content", {
        transcript: text,
      });
    });
  }

  /** Starts the authoritative listening state from the first validated frame. */
  beginCapture(traceId: string): Promise<void> {
    return this.command(async () => {
      await this.startListeningTurn(traceId, undefined);
      this.capturePrimed = true;
    });
  }

  markSpeechPlanned(segmentId = "legacy-segment"): Promise<void> {
    return this.command(async () => {
      await this.ensureSyntheticTurn();
      if (this.state.value !== "thinking" && this.state.value !== "executing_tool") return;
      this.speechPlannedForTurn = true;
      this.playbackStartedForTurn = false;
      await this.dispatch("speech.segment_planned", "tts", "metadata", { segmentId });
      this.armPlaybackStartTimeout();
    });
  }

  markPlaybackStarted(segmentId = "legacy-segment"): Promise<void> {
    return this.command(async () => {
      await this.ensureSyntheticTurn();
      if (this.state.value === "thinking" || this.state.value === "executing_tool") {
        this.speechPlannedForTurn = true;
        this.playbackStartedForTurn = true;
        this.clearPlaybackStartTimeout();
        await this.dispatch("playback.started", "speaker", "metadata", { segmentId });
      } else if (this.state.value === "speaking") {
        this.playbackStartedForTurn = true;
        this.clearPlaybackStartTimeout();
      }
      // `speech.segment_planned` normally enters speaking before the renderer
      // can acknowledge the first audible frame. That later acknowledgement is
      // idempotent; dispatching a second playback.started event would turn a
      // healthy turn into a reducer violation and trip the rollout kill switch.
    });
  }

  markPlaybackCompleted(followUp = false): Promise<void> {
    return this.command(async () => {
      if (this.state.value !== "speaking") return;
      this.playbackStartedForTurn = false;
      this.clearPlaybackStartTimeout();
      await this.dispatch("playback.completed", "speaker", "metadata", { followUp });
    });
  }

  markPlaybackFlushed(): Promise<void> {
    return this.command(async () => {
      if (this.state.value === "idle") return;
      this.playbackStartedForTurn = false;
      this.clearPlaybackStartTimeout();
      await this.dispatch("playback.flushed", "speaker", "metadata", {});
      if (this.state.value === "speaking") {
        await this.dispatch("turn.cancelled", "orchestrator", "metadata", {
          reason: "renderer-playback-flush",
        });
      }
    });
  }

  markToolStarted(toolCallId: string): Promise<void> {
    return this.command(async () => {
      if (this.state.value !== "thinking") return;
      await this.dispatch("tool.started", "tool", "metadata", { toolCallId });
    });
  }

  markToolCompleted(toolCallId: string, cancellable = true): Promise<void> {
    return this.command(async () => {
      await this.dispatch("tool.completed", "tool", "metadata", {
        toolCallId,
        cancellable,
      });
    });
  }

  interrupt(
    reason = "user-interruption",
    options: { preserveCapture?: boolean } = {},
  ): Promise<void> {
    return this.command(async () => {
      if (this.state.value === "idle" || this.state.value === "interrupted") return;
      this.capturePrimed = false;
      this.playbackStartedForTurn = false;
      this.clearPlaybackStartTimeout();
      await this.dispatch("turn.interrupt_requested", "orchestrator", "metadata", {
        reason,
        preserveCapture: options.preserveCapture === true,
      });
    });
  }

  cancel(reason = "cancelled"): Promise<void> {
    return this.command(async () => {
      if (this.state.value === "idle") return;
      this.capturePrimed = false;
      this.playbackStartedForTurn = false;
      this.clearPlaybackStartTimeout();
      await this.dispatch("turn.cancelled", "orchestrator", "metadata", { reason });
    });
  }

  async whenIdle(): Promise<void> {
    await this.commandChain;
    await this.bus.whenIdle();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearPlaybackStartTimeout();
    this.cancellation.dispose();
  }

  private responseCompleted(): Promise<void> {
    return this.command(async () => {
      if (this.state.value === "thinking") {
        await this.dispatch("response.completed", "llm", "metadata", {
          hasSpeakableContent: this.speechPlannedForTurn,
        });
      }
    });
  }

  private modelFailed(): Promise<void> {
    return this.command(async () => {
      if (this.state.value === "thinking") {
        await this.dispatch("model.failed", "llm", "metadata", { category: "provider" });
      }
    });
  }

  private command(operation: () => Promise<void>): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Conversation manager is disposed"));
    const current = this.commandChain.catch(() => undefined).then(operation);
    this.commandChain = current;
    return current;
  }

  private async ensureSyntheticTurn(): Promise<void> {
    if (this.state.value !== "idle") return;
    this.turnSequence += 1;
    this.cancellation.setTurn(this.turnSequence);
    this.factory.setContext(this.turnSequence, this.cancellation.snapshot().generation);
    this.factory.setTraceId(this.traceIdFactory());
    this.speechPlannedForTurn = false;
    this.playbackStartedForTurn = false;
    this.clearPlaybackStartTimeout();
    await this.dispatch("turn.started", "orchestrator", "metadata", {
      source: "out-of-band",
    });
    await this.dispatch("transcript.final", "orchestrator", "content", {
      transcript: "",
      synthetic: true,
    });
  }

  private async startListeningTurn(
    traceId?: string,
    options?: LegacyTurnOptions,
  ): Promise<void> {
    if (this.state.value !== "idle" && this.state.value !== "interrupted") {
      await this.dispatch("turn.interrupt_requested", "orchestrator", "metadata", {
        reason: "newer-turn",
      });
    }
    this.turnSequence += 1;
    this.cancellation.setTurn(this.turnSequence);
    this.factory.setContext(this.turnSequence, this.cancellation.snapshot().generation);
    this.factory.setTraceId(traceId ?? this.traceIdFactory());
    this.speechPlannedForTurn = false;
    this.playbackStartedForTurn = false;
    this.clearPlaybackStartTimeout();
    this.capturePrimed = false;
    await this.dispatch("turn.started", "orchestrator", "metadata", {
      source: options?.outOfBand ? "out-of-band" : "microphone",
    });
  }

  private async dispatch(
    kind: VoiceEventKind,
    producer: VoiceEventProducer,
    privacy: VoiceEventPrivacy,
    payload: VoiceEventPayload,
  ): Promise<void> {
    await this.bus.publish(this.factory.create({ kind, producer, privacy, payload }));
    await this.bus.whenIdle();
  }

  private armPlaybackStartTimeout(): void {
    this.clearPlaybackStartTimeout();
    const turnId = this.state.turnId;
    const generation = this.state.generation;
    const timeoutMs = Math.max(1, this.options.playbackStartTimeoutMs ?? 8_000);
    this.playbackStartTimer = setTimeout(() => {
      this.playbackStartTimer = null;
      if (this.disposed) return;
      void this.command(async () => {
        if (
          this.state.value !== "speaking" ||
          this.state.turnId !== turnId ||
          this.state.generation !== generation ||
          this.playbackStartedForTurn
        ) {
          return;
        }
        await this.dispatch("turn.cancelled", "orchestrator", "metadata", {
          reason: "playback-start-timeout",
        });
      }).catch(() => undefined);
    }, timeoutMs);
    this.playbackStartTimer.unref?.();
  }

  private clearPlaybackStartTimeout(): void {
    if (!this.playbackStartTimer) return;
    clearTimeout(this.playbackStartTimer);
    this.playbackStartTimer = null;
  }

  private applyEffect(effect: VoiceEffect, event: VoiceEvent): void {
    switch (effect.type) {
      case "flush_playback": {
        const reason =
          typeof event.payload.reason === "string"
            ? event.payload.reason
            : event.kind;
        this.options.onFlushPlayback?.({
          preserveCapture:
            event.kind === "turn.interrupt_requested" &&
            (reason === "newer-turn" || event.payload.preserveCapture === true),
          reason,
        });
        break;
      }
      case "abort_generation": {
        const snapshot = this.cancellation.snapshot();
        if (snapshot.generation === effect.generation) {
          const generation = this.cancellation.advance(event.kind);
          this.factory.setContext(snapshot.turnId, generation);
          this.state = { ...this.state, generation };
        }
        break;
      }
      case "emit_state_changed":
        this.options.onStateChanged?.(this.getSnapshot());
        break;
      case "emit_state_violation":
        this.options.onStateViolation?.(this.getSnapshot(), event.kind);
        break;
      default:
        break;
    }
  }
}
