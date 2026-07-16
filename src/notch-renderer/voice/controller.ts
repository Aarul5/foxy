import {
  EndpointDetector,
  ManualEndpointDetector,
  type AdaptiveEndpointHints,
  type EndpointPolicy,
} from "./endpoint";
import type { VoiceCapturePayload } from "../../shared/voice-orchestration";
import type { VoicePlaybackEventPayload } from "../../shared/voice-orchestration";
import type { VoiceStopSpeakingPayload } from "../../shared/voice-orchestration";
import type { VoiceBehaviorEventPayload } from "../../shared/voice-orchestration";
import type { VoiceCaptureTrigger } from "../../shared/voice-orchestration";
import type { VoiceAbortPayload } from "../../shared/voice-orchestration";
import type {
  VoiceCaptureAudioFrame,
  VoiceCaptureFramePayload,
  VoiceCaptureStreamCancelPayload,
  VoiceCaptureStreamEndPayload,
} from "../../shared/voice-orchestration";

const log = (...a: unknown[]) => console.log("[VOICE:ctl]", ...a);

export type VoiceState = "idle" | "recording" | "thinking" | "speaking";

export interface SpeechChunkPayload {
  bytes: Uint8Array;
  mime: string;
  turnId: number;
  seq: number;
  final: boolean;
  outOfBand?: boolean;
  traceId?: string;
  sessionId?: string;
  generation?: number;
  turnStartedAtMs?: number;
  chunkCreatedAtMs?: number;
  encoding?: "pcm_s16le" | "pcm_f32le" | "wav" | "opus";
  sampleRate?: number;
  channels?: number;
  durationMs?: number;
  timestampMs?: number;
  segmentId?: string;
  segmentSequence?: number;
  segmentFinal?: boolean;
  /** When this turn's audio FINISHES, open the mic (wake ack → listen).
   *  Event-driven — a fixed delay raced the clip length and cancelled it. */
  thenRecord?: boolean;
}

export interface VoiceControllerDeps {
  recorder: {
    start: (
      onFrame?: (
        rms: number,
        frameMs: number,
        hints?: AdaptiveEndpointHints,
        frame?: VoiceCaptureAudioFrame,
      ) => void,
    ) => Promise<void>;
    stop: (options?: { returnPcm?: boolean }) => Float32Array;
  };
  tts: {
    speak: (text: string) => void;
    playChunk: (chunk: SpeechChunkPayload, onAllDone?: () => void) => void;
    cancel: () => void;
  };
  /** Send captured PCM to main for native transcription → routing. */
  sendAudio: (payload: VoiceCapturePayload) => void;
  sendAudioFrame?: (payload: VoiceCaptureFramePayload) => void;
  endAudioStream?: (payload: VoiceCaptureStreamEndPayload) => void;
  cancelAudioStream?: (payload: VoiceCaptureStreamCancelPayload) => void;
  /** Tell main to abort an in-flight turn (barge-in during "thinking"). */
  abort: (payload?: VoiceAbortPayload) => void;
  setState: (state: VoiceState) => void;
  reportPlayback?: (event: VoicePlaybackEventPayload) => void;
  reportBehavior?: (event: VoiceBehaviorEventPayload) => void;
  createEndpoint?: (trigger: VoiceCaptureTrigger) => EndpointPolicy;
}

/** Renderer push-to-talk state machine: tap to record, tap to send. The audio
 *  is transcribed + answered by main; this drives the mic + TTS + status.
 *  States: idle → recording → thinking → speaking → idle. DOM-free (deps
 *  injected) → testable. */
export class VoiceController {
  private state: VoiceState = "idle";
  // A wake ack is playing and the mic should open when it ends. Cleared by
  // any cancel/stop so a killed ack never ghost-opens the mic.
  private recordAfterTurn = false;
  private captureStartedAtMs = 0;
  private endpointAtMs = 0;
  private captureTraceId = "";
  private activePlayback: Pick<
    VoicePlaybackEventPayload,
    "turnId" | "generation" | "segmentId"
  > | null = null;
  private playbackStarted = false;
  private activeEndpoint: EndpointPolicy | null = null;
  private streamedCaptureFrames = 0;
  constructor(private readonly deps: VoiceControllerDeps) {}

  getState(): VoiceState {
    return this.state;
  }
  private set(s: VoiceState): void {
    const previous = this.state;
    log("state:", previous, "→", s);
    this.state = s;
    this.deps.setState(s);
    this.behavior("state.changed", {
      from: previous,
      to: s,
    });
  }

  private newTraceId(): string {
    return globalThis.crypto?.randomUUID?.() ??
      `voice-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  /** Tap: idle → record; recording → stop + send; otherwise → cancel. */
  toggle(trigger: VoiceCaptureTrigger = "manual"): void {
    if (this.state === "idle") {
      this.captureStartedAtMs = Date.now();
      this.endpointAtMs = 0;
      this.captureTraceId = this.newTraceId();
      this.streamedCaptureFrames = 0;
      log(
        `latency trace=${this.captureTraceId} stage=capture-start elapsedMs=0`,
      );
      this.behavior("capture.started", { trigger });
      this.set("recording");
      const endpoint: EndpointPolicy =
        this.deps.createEndpoint?.(trigger) ??
        (trigger === "manual" ? new ManualEndpointDetector() : new EndpointDetector());
      this.activeEndpoint = endpoint;
      void this.deps.recorder
        .start((rms, frameMs, hints, frame) => {
          if (this.state !== "recording") return; // sent/cancelled — ignore stragglers
          if (frame && this.deps.sendAudioFrame) {
            this.streamedCaptureFrames++;
            this.deps.sendAudioFrame({
              ...frame,
              traceId: this.captureTraceId,
            });
          }
          if (hints) endpoint.updateHints?.(hints);
          const verdict = endpoint.feed(rms, frameMs);
          if (verdict === "send") {
            this.endpointAtMs = Date.now();
            log(
              `latency trace=${this.captureTraceId} stage=endpoint elapsedMs=${this.endpointAtMs - this.captureStartedAtMs}`,
            );
            log("auto-endpoint → send");
            this.behavior("endpoint.decided", {
              reason: "automatic",
              elapsedMs: this.endpointAtMs - this.captureStartedAtMs,
            });
            this.toggle(); // same path as the second tap
          } else if (verdict === "cancel") {
            // Dead air — nothing was said. Discard quietly instead of
            // shipping silence to the transcriber.
            log("auto-endpoint → cancel (no speech)");
            this.behavior("endpoint.decided", {
              reason: "no-speech",
              elapsedMs: Date.now() - this.captureStartedAtMs,
            });
            this.deps.recorder.stop({
              returnPcm: !this.deps.sendAudioFrame,
            });
            this.cancelCaptureStream("no-speech");
            this.activeEndpoint = null;
            this.captureTraceId = "";
            this.set("idle");
          }
        })
        .catch((e) => {
          log("recorder start failed → idle:", e);
          this.cancelCaptureStream("capture-failed");
          this.captureTraceId = "";
          this.activeEndpoint = null;
          this.set("idle");
        });
    } else if (this.state === "recording") {
      const streaming = !!this.deps.sendAudioFrame;
      const pcm = this.deps.recorder.stop({ returnPcm: !streaming });
      this.activeEndpoint = null;
      if ((!streaming && pcm.length === 0) || (streaming && this.streamedCaptureFrames === 0)) {
        log("no audio captured → idle");
        this.cancelCaptureStream("user-cancel");
        this.captureTraceId = "";
        this.set("idle");
        return;
      }
      if (!this.endpointAtMs) {
        this.endpointAtMs = Date.now();
        log(
          `latency trace=${this.captureTraceId} stage=endpoint elapsedMs=${this.endpointAtMs - this.captureStartedAtMs} mode=manual`,
        );
        this.behavior("endpoint.decided", {
          reason: "manual",
          elapsedMs: this.endpointAtMs - this.captureStartedAtMs,
        });
      }
      this.set("thinking");
      if (streaming) {
        this.deps.endAudioStream?.({
          traceId: this.captureTraceId || this.newTraceId(),
          captureStartedAtMs: this.captureStartedAtMs || this.endpointAtMs,
          endpointAtMs: this.endpointAtMs,
        });
        return;
      }
      log("→ sending", pcm.length, "samples to main");
      this.deps.sendAudio({
        pcm,
        traceId: this.captureTraceId || this.newTraceId(),
        captureStartedAtMs: this.captureStartedAtMs || this.endpointAtMs,
        endpointAtMs: this.endpointAtMs,
      });
    } else {
      // A hotkey during thought/playback means "that is wrong; listen to my
      // replacement". It must not require a third press after cancellation.
      this.interruptAndListen(trigger);
    }
  }

  /** Cancel the active generation and immediately own one replacement mic turn. */
  interruptAndListen(trigger: VoiceCaptureTrigger = "manual"): void {
    if (this.state === "recording") return;
    if (this.state === "idle") {
      this.toggle(trigger);
      return;
    }
    const interruptedState = this.state;
    log("interrupt → listen (was", interruptedState + ")");
    this.recordAfterTurn = false;
    this.captureTraceId = "";
    this.activeEndpoint = null;
    this.deps.tts.cancel();
    this.reportPlayback("flushed");
    this.behavior("turn.replaced", { from: interruptedState, trigger });
    // IPC is queued before recorder.start(), so main invalidates the old turn
    // first. Its renderer flush carries preserveCapture for the new stream.
    this.deps.abort({ preserveCapture: true });
    this.set("idle");
    this.toggle(trigger);
  }

  /** Main's spoken reply arrived. While idle we normally ignore a reply that
   *  lands after a cancel (barge-in) — but an out-of-band reply (text-drive /
   *  Testing tab) never ran the mic flow, so it should always be spoken. */
  onSpeak(text: string, outOfBand = false): void {
    if (this.state === "idle" && !outOfBand) {
      log("reply after cancel — not speaking");
      return;
    }
    this.set("speaking");
    this.activePlayback = null;
    this.playbackStarted = true;
    this.reportPlayback("started");
    this.deps.tts.speak(text);
  }
  /** Main sent a streamed speech chunk → queue/play it. While idle we ignore
   *  chunks from a cancelled turn (barge-in) — but an out-of-band chunk
   *  (text-drive / Testing tab) never ran the mic flow, so it always plays. */
  onPlayChunk(chunk: SpeechChunkPayload): void {
    if (this.state === "idle" && !chunk.outOfBand) {
      this.deps.tts.cancel();
      return;
    }
    if (chunk.thenRecord) this.recordAfterTurn = true;
    if (this.activePlayback?.turnId !== chunk.turnId) {
      this.activePlayback = {
        turnId: chunk.turnId,
        generation: chunk.generation,
        segmentId: `turn-${chunk.turnId}`,
      };
      this.playbackStarted = false;
    }
    this.set("speaking");
    if (!this.playbackStarted) {
      this.playbackStarted = true;
      this.reportPlayback("started");
    }
    this.deps.tts.playChunk(chunk, () => this.onSpeakDone());
  }
  /** TTS finished (wired to the utterance 'end' / audio 'ended' event). */
  onSpeakDone(): void {
    if (this.state !== "speaking") return;
    const followUp = this.recordAfterTurn;
    this.reportPlayback("completed", followUp);
    this.activePlayback = null;
    this.playbackStarted = false;
    if (this.recordAfterTurn) {
      // The wake ack finished — open the mic now, exactly at clip end.
      this.recordAfterTurn = false;
      log("wake ack done → recording");
      this.set("idle");
      this.toggle("hands-free");
      return;
    }
    this.set("idle");
  }
  /** Main says the turn is over with nothing (more) to speak, or barge-in. */
  onStopSpeaking(options: VoiceStopSpeakingPayload = {}): void {
    const preserveCapture =
      options.preserveCapture === true && this.state === "recording";
    log(
      preserveCapture
        ? "flush old playback; preserving replacement capture"
        : "stop/idle from main",
    );
    this.recordAfterTurn = false;
    this.deps.tts.cancel();
    this.reportPlayback("flushed");
    this.activePlayback = null;
    this.playbackStarted = false;
    if (preserveCapture) return;
    if (this.state === "recording") {
      this.deps.recorder.stop({ returnPcm: !this.deps.sendAudioFrame });
      this.cancelCaptureStream("user-cancel");
      this.captureTraceId = "";
      this.endpointAtMs = 0;
      this.activeEndpoint = null;
    }
    this.set("idle");
  }

  /** Permission revocation or active-device removal must never strand the UI. */
  onCaptureUnavailable(): void {
    if (this.state !== "recording") return;
    this.deps.recorder.stop({ returnPcm: !this.deps.sendAudioFrame });
    this.cancelCaptureStream("capture-unavailable");
    this.captureTraceId = "";
    this.endpointAtMs = 0;
    this.activeEndpoint = null;
    this.set("idle");
  }

  /** Streaming STT and optional local VAD can refine the active endpoint. */
  updateEndpointHints(
    hints: AdaptiveEndpointHints,
    traceId?: string,
  ): void {
    if (traceId && traceId !== this.captureTraceId) return;
    this.activeEndpoint?.updateHints?.(hints);
  }

  private cancelCaptureStream(
    reason: VoiceCaptureStreamCancelPayload["reason"],
  ): void {
    if (!this.deps.sendAudioFrame || !this.captureTraceId) return;
    this.deps.cancelAudioStream?.({ traceId: this.captureTraceId, reason });
    this.streamedCaptureFrames = 0;
  }

  private reportPlayback(
    type: VoicePlaybackEventPayload["type"],
    followUp = false,
  ): void {
    this.deps.reportPlayback?.({
      type,
      ...this.activePlayback,
      followUp: type === "completed" ? followUp : undefined,
      occurredAtMs: Date.now(),
    });
    this.behavior(`playback.${type}`, { followUp });
  }

  private behavior(
    name: string,
    attributes?: Record<string, string | number | boolean>,
  ): void {
    this.deps.reportBehavior?.({
      name,
      occurredAtMs: Date.now(),
      traceId: this.captureTraceId || this.activePlayback?.segmentId,
      state: this.state,
      attributes,
    });
  }
}
