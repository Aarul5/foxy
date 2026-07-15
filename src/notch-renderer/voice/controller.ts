import { EndpointDetector } from "./endpoint";
import type { VoiceCapturePayload } from "../../shared/voice-orchestration";
import type { VoicePlaybackEventPayload } from "../../shared/voice-orchestration";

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
  /** When this turn's audio FINISHES, open the mic (wake ack → listen).
   *  Event-driven — a fixed delay raced the clip length and cancelled it. */
  thenRecord?: boolean;
}

export interface VoiceControllerDeps {
  recorder: {
    start: (onFrame?: (rms: number, frameMs: number) => void) => Promise<void>;
    stop: () => Float32Array;
  };
  tts: {
    speak: (text: string) => void;
    playChunk: (chunk: SpeechChunkPayload, onAllDone?: () => void) => void;
    cancel: () => void;
  };
  /** Send captured PCM to main for native transcription → routing. */
  sendAudio: (payload: VoiceCapturePayload) => void;
  /** Tell main to abort an in-flight turn (barge-in during "thinking"). */
  abort: () => void;
  setState: (state: VoiceState) => void;
  reportPlayback?: (event: VoicePlaybackEventPayload) => void;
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
  constructor(private readonly deps: VoiceControllerDeps) {}

  getState(): VoiceState {
    return this.state;
  }
  private set(s: VoiceState): void {
    log("state:", this.state, "→", s);
    this.state = s;
    this.deps.setState(s);
  }

  private newTraceId(): string {
    return globalThis.crypto?.randomUUID?.() ??
      `voice-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  /** Tap: idle → record; recording → stop + send; otherwise → cancel. */
  toggle(): void {
    if (this.state === "idle") {
      this.captureStartedAtMs = Date.now();
      this.endpointAtMs = 0;
      this.captureTraceId = this.newTraceId();
      log(
        `latency trace=${this.captureTraceId} stage=capture-start elapsedMs=0`,
      );
      this.set("recording");
      const endpoint = new EndpointDetector();
      void this.deps.recorder
        .start((rms, frameMs) => {
          if (this.state !== "recording") return; // sent/cancelled — ignore stragglers
          const verdict = endpoint.feed(rms, frameMs);
          if (verdict === "send") {
            this.endpointAtMs = Date.now();
            log(
              `latency trace=${this.captureTraceId} stage=endpoint elapsedMs=${this.endpointAtMs - this.captureStartedAtMs}`,
            );
            log("auto-endpoint → send");
            this.toggle(); // same path as the second tap
          } else if (verdict === "cancel") {
            // Dead air — nothing was said. Discard quietly instead of
            // shipping silence to the transcriber.
            log("auto-endpoint → cancel (no speech)");
            this.deps.recorder.stop();
            this.captureTraceId = "";
            this.set("idle");
          }
        })
        .catch((e) => {
          log("recorder start failed → idle:", e);
          this.captureTraceId = "";
          this.set("idle");
        });
    } else if (this.state === "recording") {
      const pcm = this.deps.recorder.stop();
      if (pcm.length === 0) {
        log("no audio captured → idle");
        this.captureTraceId = "";
        this.set("idle");
        return;
      }
      if (!this.endpointAtMs) {
        this.endpointAtMs = Date.now();
        log(
          `latency trace=${this.captureTraceId} stage=endpoint elapsedMs=${this.endpointAtMs - this.captureStartedAtMs} mode=manual`,
        );
      }
      this.set("thinking");
      log("→ sending", pcm.length, "samples to main");
      this.deps.sendAudio({
        pcm,
        traceId: this.captureTraceId || this.newTraceId(),
        captureStartedAtMs: this.captureStartedAtMs || this.endpointAtMs,
        endpointAtMs: this.endpointAtMs,
      });
    } else {
      // thinking/speaking → cancel
      log("toggle → cancel (was", this.state + ")");
      this.recordAfterTurn = false;
      this.captureTraceId = "";
      this.deps.tts.cancel();
      this.reportPlayback("flushed");
      if (this.state === "thinking") this.deps.abort();
      this.set("idle");
    }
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
      this.toggle();
      return;
    }
    this.set("idle");
  }
  /** Main says the turn is over with nothing (more) to speak, or barge-in. */
  onStopSpeaking(): void {
    log("stop/idle from main");
    this.recordAfterTurn = false;
    this.deps.tts.cancel();
    this.reportPlayback("flushed");
    this.activePlayback = null;
    this.playbackStarted = false;
    this.set("idle");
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
  }
}
