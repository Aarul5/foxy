export const OVERLAP_CLASSIFIER_VERSION = "foxy-overlap-v1";

export type OverlapDecisionClassification =
  | "backchannel"
  | "interruption"
  | "noise"
  | "uncertain";

export type InterruptionMode =
  | "stop"
  | "correction"
  | "take_floor";

export interface OverlapEvidence {
  candidateId: string;
  transcript: string;
  transcriptStable: boolean;
  speechDurationMs: number;
  continuationObserved: boolean;
  nonLexical: boolean;
  echoRisk: "low" | "uncertain" | "high";
  renderCorrelation: number;
  clippingRate: number;
  backchannelAcousticConfidence: number;
  prosodyContinuationConfidence: number;
  directedSpeechConfidence: number;
  language?: string;
}

export interface OverlapDecision {
  classification: OverlapDecisionClassification;
  confidence: number;
  reason: string;
  mode?: InterruptionMode;
  evidenceVersion: typeof OVERLAP_CLASSIFIER_VERSION;
}

export interface OverlapClassifierConfig {
  backchannelMaxMs: number;
  takeFloorMinMs: number;
  acousticBackchannelThreshold: number;
  prosodyContinuationThreshold: number;
  echoCorrelationThreshold: number;
  clippingRateThreshold: number;
}

export const DEFAULT_OVERLAP_CLASSIFIER_CONFIG: OverlapClassifierConfig = {
  backchannelMaxMs: 900,
  takeFloorMinMs: 1_000,
  acousticBackchannelThreshold: 0.65,
  prosodyContinuationThreshold: 0.72,
  echoCorrelationThreshold: 0.82,
  clippingRateThreshold: 0.08,
};

/**
 * Actor-side overlap policy. Acoustic evidence can cause reversible ducking at
 * the renderer, but only this bounded, versioned policy may classify the floor.
 * Lexical acknowledgements are never sufficient without acoustic/contextual
 * agreement.
 */
export class OverlapClassifier {
  constructor(
    private readonly config: OverlapClassifierConfig =
      DEFAULT_OVERLAP_CLASSIFIER_CONFIG,
  ) {}

  classify(evidence: OverlapEvidence): OverlapDecision {
    validateOverlapEvidence(evidence);
    const base = {
      evidenceVersion: OVERLAP_CLASSIFIER_VERSION,
    } as const;

    if (
      evidence.echoRisk === "high" ||
      evidence.renderCorrelation >= this.config.echoCorrelationThreshold ||
      evidence.clippingRate >= this.config.clippingRateThreshold
    ) {
      return {
        ...base,
        classification: "noise",
        confidence: clamp01(
          Math.max(
            evidence.echoRisk === "high" ? 0.98 : 0,
            evidence.renderCorrelation,
            evidence.clippingRate /
              this.config.clippingRateThreshold,
          ),
        ),
        reason:
          evidence.clippingRate >= this.config.clippingRateThreshold
            ? "clipped_overlap"
            : "render_echo_overlap",
      };
    }

    const control = exactInterruptionControl(evidence.transcript);
    if (
      control &&
      evidence.transcriptStable &&
      evidence.directedSpeechConfidence >= 0.45
    ) {
      return {
        ...base,
        classification: "interruption",
        confidence: 1,
        reason: `deterministic_${control}`,
        mode: control === "stop" ? "stop" : "correction",
      };
    }

    if (
      evidence.continuationObserved ||
      evidence.speechDurationMs >= this.config.takeFloorMinMs ||
      (evidence.prosodyContinuationConfidence >=
        this.config.prosodyContinuationThreshold &&
        evidence.speechDurationMs >= 500)
    ) {
      return {
        ...base,
        classification: "interruption",
        confidence: clamp01(
          Math.max(
            evidence.continuationObserved ? 0.94 : 0,
            evidence.speechDurationMs / 1_500,
            evidence.prosodyContinuationConfidence,
          ),
        ),
        reason: evidence.continuationObserved
          ? "continued_overlap_clause"
          : "sustained_overlap",
        mode: correctionLike(evidence.transcript)
          ? "correction"
          : "take_floor",
      };
    }

    const shortEnough =
      evidence.speechDurationMs <= this.config.backchannelMaxMs;
    const acousticBackchannel =
      evidence.backchannelAcousticConfidence >=
      this.config.acousticBackchannelThreshold;
    const prosodyAllowsBackchannel =
      evidence.prosodyContinuationConfidence < 0.45;
    if (
      shortEnough &&
      !evidence.continuationObserved &&
      acousticBackchannel &&
      prosodyAllowsBackchannel &&
      (evidence.nonLexical ||
        (evidence.transcriptStable &&
          lexicalBackchannel(evidence.transcript)))
    ) {
      return {
        ...base,
        classification: "backchannel",
        confidence: clamp01(
          0.55 * evidence.backchannelAcousticConfidence +
            0.25 *
              (1 -
                evidence.speechDurationMs /
                  this.config.backchannelMaxMs) +
            0.2 * (evidence.nonLexical ? 1 : 0.8),
        ),
        reason: evidence.nonLexical
          ? "acoustic_nonlexical_backchannel"
          : "acoustic_lexical_backchannel",
      };
    }

    if (
      evidence.transcriptStable &&
      evidence.transcript.trim().length > 0 &&
      evidence.directedSpeechConfidence >= 0.55 &&
      evidence.speechDurationMs >= 450
    ) {
      return {
        ...base,
        classification: "interruption",
        confidence: clamp01(
          0.55 +
            0.25 * evidence.directedSpeechConfidence +
            0.2 *
              Math.min(
                1,
                evidence.speechDurationMs /
                  this.config.takeFloorMinMs,
              ),
        ),
        reason: "stable_directed_overlap",
        mode: correctionLike(evidence.transcript)
          ? "correction"
          : "take_floor",
      };
    }

    return {
      ...base,
      classification: "uncertain",
      confidence: clamp01(
        1 -
          Math.abs(
            evidence.backchannelAcousticConfidence -
              evidence.prosodyContinuationConfidence,
          ),
      ),
      reason: "bounded_observation_required",
    };
  }
}

function exactInterruptionControl(
  transcript: string,
): "stop" | "wait" | undefined {
  const normalized = normalize(transcript);
  if (
    normalized === "stop" ||
    normalized === "stop speaking" ||
    normalized === "be quiet" ||
    normalized === "cancel that"
  ) {
    return "stop";
  }
  if (
    normalized === "wait" ||
    normalized === "hold on" ||
    normalized === "one moment"
  ) {
    return "wait";
  }
  return undefined;
}

function lexicalBackchannel(transcript: string): boolean {
  return new Set([
    "mm hm",
    "mhm",
    "uh huh",
    "yeah",
    "yep",
    "right",
    "okay",
    "ok",
  ]).has(normalize(transcript));
}

function correctionLike(transcript: string): boolean {
  const normalized = normalize(transcript);
  return /^(no|actually|wait|but|yeah but|okay but)\b/u.test(normalized);
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function validateOverlapEvidence(evidence: OverlapEvidence): void {
  if (
    !evidence ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(
      evidence.candidateId,
    ) ||
    typeof evidence.transcript !== "string" ||
    evidence.transcript.length > 16_000 ||
    (!evidence.nonLexical && evidence.transcript.trim().length === 0) ||
    typeof evidence.transcriptStable !== "boolean" ||
    !Number.isFinite(evidence.speechDurationMs) ||
    evidence.speechDurationMs < 0 ||
    evidence.speechDurationMs > 120_000 ||
    typeof evidence.continuationObserved !== "boolean" ||
    typeof evidence.nonLexical !== "boolean" ||
    !["low", "uncertain", "high"].includes(evidence.echoRisk) ||
    !isProbability(evidence.renderCorrelation) ||
    !isProbability(evidence.clippingRate) ||
    !isProbability(evidence.backchannelAcousticConfidence) ||
    !isProbability(evidence.prosodyContinuationConfidence) ||
    !isProbability(evidence.directedSpeechConfidence) ||
    (evidence.language !== undefined &&
      (typeof evidence.language !== "string" ||
        evidence.language.length > 32))
  ) {
    throw new Error("Invalid overlap evidence");
  }
}

function isProbability(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
