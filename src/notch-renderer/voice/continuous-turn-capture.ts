import type {
  VoiceCapturePayload,
  VoiceV3AcousticEvidence,
} from "../../shared/voice-orchestration";
import type { VoiceV3OwnedFrame } from "./voice-device-controller";

export interface ContinuousTurnCaptureConfig {
  speechStartProbability: number;
  speechEndProbability: number;
  attackFrames: number;
  preRollFrames: number;
  minSpeechMs: number;
  endpointSilenceMs: number;
  maxTurnMs: number;
  maxSamples: number;
}

export const DEFAULT_CONTINUOUS_TURN_CAPTURE: ContinuousTurnCaptureConfig = {
  speechStartProbability: 0.65,
  speechEndProbability: 0.35,
  attackFrames: 4,
  preRollFrames: 15,
  minSpeechMs: 300,
  endpointSilenceMs: 650,
  maxTurnMs: 30_000,
  maxSamples: 480_000,
};

export interface ContinuousTurnCaptureOptions {
  send: (payload: VoiceCapturePayload) => void;
  createTraceId?: () => string;
  now?: () => number;
  config?: Partial<ContinuousTurnCaptureConfig>;
}

/**
 * Renderer-edge V3 endpoint capture.
 *
 * It listens for the entire engaged session and emits one bounded utterance
 * after semantic-friendly silence. It never requires a wake word and it
 * deliberately yields during assistant playback; qualified overlap remains on
 * the duplex/barge-in path where echo safety can be adjudicated separately.
 */
export class ContinuousTurnCapture {
  private readonly now: () => number;
  private readonly createTraceId: () => string;
  private readonly config: ContinuousTurnCaptureConfig;
  private preRoll: Float32Array[] = [];
  private attack = 0;
  private frames: Float32Array[] = [];
  private sampleCount = 0;
  private speechMs = 0;
  private silenceMs = 0;
  private traceId: string | null = null;
  private captureStartedAtMs = 0;

  constructor(private readonly options: ContinuousTurnCaptureOptions) {
    this.now = options.now ?? Date.now;
    this.createTraceId =
      options.createTraceId ??
      (() =>
        globalThis.crypto?.randomUUID?.() ??
        `v3-live-${this.now()}-${Math.random().toString(16).slice(2)}`);
    this.config = {
      ...DEFAULT_CONTINUOUS_TURN_CAPTURE,
      ...options.config,
    };
  }

  observe(
    owned: VoiceV3OwnedFrame,
    evidence: VoiceV3AcousticEvidence,
  ): void {
    if (
      evidence.assistantSpeaking ||
      evidence.echoRisk === "high" ||
      owned.frame.data.length === 0
    ) {
      this.reset();
      return;
    }
    const probableSpeech =
      evidence.speechProbability >= this.config.speechStartProbability;
    if (!this.traceId) {
      this.pushPreRoll(owned.frame.data);
      this.attack = probableSpeech ? this.attack + 1 : 0;
      if (this.attack < this.config.attackFrames) return;
      this.start();
      return;
    }

    this.append(owned.frame.data);
    if (probableSpeech) {
      this.speechMs += owned.frame.durationMs;
      this.silenceMs = 0;
    } else if (
      evidence.speechProbability <= this.config.speechEndProbability
    ) {
      this.silenceMs += owned.frame.durationMs;
    }
    const elapsedMs = this.now() - this.captureStartedAtMs;
    if (
      (this.speechMs >= this.config.minSpeechMs &&
        this.silenceMs >= this.config.endpointSilenceMs) ||
      elapsedMs >= this.config.maxTurnMs ||
      this.sampleCount >= this.config.maxSamples
    ) {
      this.commit();
    }
  }

  reset(): void {
    this.preRoll = [];
    this.attack = 0;
    this.frames = [];
    this.sampleCount = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.traceId = null;
    this.captureStartedAtMs = 0;
  }

  private start(): void {
    this.traceId = this.createTraceId();
    this.captureStartedAtMs = this.now();
    this.frames = this.preRoll.map((frame) => new Float32Array(frame));
    this.sampleCount = this.frames.reduce(
      (sum, frame) => sum + frame.length,
      0,
    );
    this.speechMs =
      this.attack *
      ((this.preRoll.at(-1)?.length ?? 320) / 16_000) *
      1_000;
    this.silenceMs = 0;
    this.attack = 0;
    this.preRoll = [];
  }

  private append(data: Float32Array): void {
    if (this.sampleCount + data.length > this.config.maxSamples) return;
    const copy = new Float32Array(data);
    this.frames.push(copy);
    this.sampleCount += copy.length;
  }

  private commit(): void {
    const traceId = this.traceId;
    if (!traceId || this.sampleCount === 0) {
      this.reset();
      return;
    }
    const pcm = new Float32Array(this.sampleCount);
    let offset = 0;
    for (const frame of this.frames) {
      pcm.set(frame, offset);
      offset += frame.length;
    }
    const endpointAtMs = this.now();
    this.options.send({
      pcm,
      traceId,
      captureStartedAtMs: this.captureStartedAtMs,
      endpointAtMs,
    });
    this.reset();
  }

  private pushPreRoll(data: Float32Array): void {
    this.preRoll.push(new Float32Array(data));
    while (this.preRoll.length > this.config.preRollFrames) {
      this.preRoll.shift();
    }
  }
}
