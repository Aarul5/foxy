// Silence auto-endpoint for a recording turn: after enough speech has been
// heard, a sustained silence run means "the user finished — send it". Pure
// math over per-frame RMS; the Recorder computes RMS, the controller acts.

export interface EndpointConfig {
  /** RMS at/above which a frame counts as speech. */
  speechRms: number;
  /** Total speech required before silence can end the turn. */
  minSpeechMs: number;
  /** Continuous silence run that ends the turn. */
  silenceMs: number;
  /** Hard cap — send regardless (mirrors max useful utterance length). */
  maxTurnMs: number;
  /** No speech at all for this long → cancel the turn (dead-air bail-out —
   *  e.g. a wake trigger where the user already said everything). */
  noSpeechCancelMs: number;
}

export const DEFAULT_ENDPOINT: EndpointConfig = {
  speechRms: 0.015,
  minSpeechMs: 600,
  silenceMs: 3_200,
  maxTurnMs: 60_000,
  noSpeechCancelMs: 15_000,
};

export const MANUAL_ENDPOINT: EndpointConfig = {
  ...DEFAULT_ENDPOINT,
  // A push-to-talk turn belongs to the user until the second hotkey. These are
  // safety bounds only; silence never submits a manual turn.
  silenceMs: Number.POSITIVE_INFINITY,
  maxTurnMs: 60_000,
  noSpeechCancelMs: 15_000,
};

export type EndpointVerdict = "continue" | "send" | "cancel";

export interface EndpointPolicy {
  feed(rms: number, frameMs: number): EndpointVerdict;
  updateHints?(hints: AdaptiveEndpointHints): void;
}

export class EndpointDetector {
  private speechMs = 0;
  private silenceRunMs = 0;
  private totalMs = 0;

  constructor(private readonly cfg: EndpointConfig = DEFAULT_ENDPOINT) {}

  feed(rms: number, frameMs: number): EndpointVerdict {
    this.totalMs += frameMs;
    if (rms >= this.cfg.speechRms) {
      this.speechMs += frameMs;
      this.silenceRunMs = 0;
    } else if (this.speechMs > 0) {
      this.silenceRunMs += frameMs;
    }
    if (this.speechMs === 0 && this.totalMs >= this.cfg.noSpeechCancelMs) {
      return "cancel";
    }
    if (this.totalMs >= this.cfg.maxTurnMs) return "send";
    if (
      this.speechMs >= this.cfg.minSpeechMs &&
      this.silenceRunMs >= this.cfg.silenceMs
    ) {
      return "send";
    }
    return "continue";
  }
}

export class ManualEndpointDetector extends EndpointDetector {
  constructor(config: EndpointConfig = MANUAL_ENDPOINT) {
    super(config);
  }
}

export interface AdaptiveEndpointHints {
  neuralSpeechProbability?: number;
  sttStability?: number;
  incompletePhrase?: boolean;
}

export interface AdaptiveEndpointConfig extends EndpointConfig {
  initialNoiseFloor: number;
  noiseFloorAlpha: number;
  noiseMultiplier: number;
  neuralSpeechThreshold: number;
  neuralSilenceThreshold: number;
  unstableMarginMs: number;
  incompletePhraseMarginMs: number;
  wakeMarginMs: number;
  noSemanticMarginMs: number;
  mode: "foreground" | "wake";
}

export const DEFAULT_ADAPTIVE_ENDPOINT: AdaptiveEndpointConfig = {
  ...DEFAULT_ENDPOINT,
  silenceMs: 1_200,
  maxTurnMs: 60_000,
  initialNoiseFloor: 0.003,
  noiseFloorAlpha: 0.96,
  noiseMultiplier: 3,
  neuralSpeechThreshold: 0.65,
  neuralSilenceThreshold: 0.35,
  unstableMarginMs: 600,
  incompletePhraseMarginMs: 2_200,
  wakeMarginMs: 300,
  noSemanticMarginMs: 2_000,
  mode: "foreground",
};

/**
 * Adaptive local endpoint policy. RMS is always available; neural VAD and STT
 * hints are optional and can be attached later without changing the controller.
 */
export class AdaptiveEndpointDetector implements EndpointPolicy {
  private speechMs = 0;
  private silenceRunMs = 0;
  private totalMs = 0;
  private noiseFloor: number;
  private hints: AdaptiveEndpointHints = {};

  constructor(
    private readonly cfg: AdaptiveEndpointConfig = DEFAULT_ADAPTIVE_ENDPOINT,
  ) {
    this.noiseFloor = cfg.initialNoiseFloor;
  }

  updateHints(hints: AdaptiveEndpointHints): void {
    this.hints = {
      neuralSpeechProbability: boundedProbability(
        hints.neuralSpeechProbability ?? this.hints.neuralSpeechProbability,
      ),
      sttStability: boundedProbability(
        hints.sttStability ?? this.hints.sttStability,
      ),
      incompletePhrase:
        typeof hints.incompletePhrase === "boolean"
          ? hints.incompletePhrase
          : this.hints.incompletePhrase,
    };
  }

  feed(rms: number, frameMs: number): EndpointVerdict {
    const safeRms = Number.isFinite(rms) ? Math.max(0, rms) : 0;
    const safeFrameMs = Number.isFinite(frameMs) ? Math.max(0, frameMs) : 0;
    this.totalMs += safeFrameMs;
    const adaptiveThreshold = Math.max(
      this.cfg.speechRms,
      this.noiseFloor * this.cfg.noiseMultiplier,
    );
    const neural = this.hints.neuralSpeechProbability;
    const isSpeech =
      neural !== undefined && neural >= this.cfg.neuralSpeechThreshold
        ? true
        : neural !== undefined && neural <= this.cfg.neuralSilenceThreshold
          ? false
          : safeRms >= adaptiveThreshold;

    if (isSpeech) {
      this.speechMs += safeFrameMs;
      this.silenceRunMs = 0;
    } else {
      this.noiseFloor =
        this.cfg.noiseFloorAlpha * this.noiseFloor +
        (1 - this.cfg.noiseFloorAlpha) * safeRms;
      if (this.speechMs > 0) this.silenceRunMs += safeFrameMs;
    }

    if (this.speechMs === 0 && this.totalMs >= this.cfg.noSpeechCancelMs)
      return "cancel";
    if (this.totalMs >= this.cfg.maxTurnMs) return "send";
    let requiredSilenceMs = this.cfg.silenceMs;
    if (
      this.hints.sttStability === undefined &&
      this.hints.incompletePhrase === undefined
    ) {
      requiredSilenceMs += this.cfg.noSemanticMarginMs;
    }
    if (
      this.hints.sttStability !== undefined &&
      this.hints.sttStability < 0.8
    ) {
      requiredSilenceMs += this.cfg.unstableMarginMs;
    }
    if (this.hints.incompletePhrase)
      requiredSilenceMs += this.cfg.incompletePhraseMarginMs;
    if (this.cfg.mode === "wake") requiredSilenceMs += this.cfg.wakeMarginMs;
    if (
      this.speechMs >= this.cfg.minSpeechMs &&
      this.silenceRunMs >= requiredSilenceMs
    ) {
      return "send";
    }
    return "continue";
  }

  snapshot(): {
    noiseFloor: number;
    speechMs: number;
    silenceRunMs: number;
    totalMs: number;
  } {
    return {
      noiseFloor: this.noiseFloor,
      speechMs: this.speechMs,
      silenceRunMs: this.silenceRunMs,
      totalMs: this.totalMs,
    };
  }
}

function boundedProbability(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : undefined;
}
