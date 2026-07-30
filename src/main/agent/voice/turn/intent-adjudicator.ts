import type {
  TurnActionPermission,
  TurnIntentClassification,
} from "../../session-v3/commands";

export interface CommittedTurnIntentEvidence {
  decisionId: string;
  committed: boolean;
  transcript: string;
  transcriptStable: boolean;
  overlap: boolean;
  speechDurationMs: number;
  continuationObserved: boolean;
  nonLexical: boolean;
  backchannelAcousticConfidence: number;
  echoRisk: "low" | "uncertain" | "high";
  engagedSession: boolean;
  foregroundInteraction: boolean;
  recentAssistantPromptMs?: number;
  directedSpeechConfidence: number;
  explicitCommandConfidence: number;
  language?: string;
}

export interface TurnIntentAdjudication {
  decisionId: string;
  classification: TurnIntentClassification;
  confidence: number;
  reason: string;
  explicitCommand: boolean;
  actionPermission: TurnActionPermission;
  control?: "mute" | "stop";
}

export interface IntentAdjudicatorConfig {
  minimumAttention: number;
  explicitCommandThreshold: number;
  backchannelMaxMs: number;
  recentPromptWindowMs: number;
}

export const DEFAULT_INTENT_ADJUDICATOR_CONFIG: IntentAdjudicatorConfig = {
  minimumAttention: 0.55,
  explicitCommandThreshold: 0.8,
  backchannelMaxMs: 900,
  recentPromptWindowMs: 30_000,
};

/**
 * A bounded policy gate, not an executor. Even its strongest result only
 * permits a later registered action candidate to be considered.
 */
export class IntentAdjudicator {
  constructor(
    private readonly config: IntentAdjudicatorConfig = DEFAULT_INTENT_ADJUDICATOR_CONFIG,
  ) {}

  adjudicate(evidence: CommittedTurnIntentEvidence): TurnIntentAdjudication {
    validateEvidence(evidence);
    if (!evidence.committed) {
      return this.ignore(evidence, "uncommitted_turn");
    }
    if (!evidence.transcriptStable) {
      return this.ignore(evidence, "unstable_transcript");
    }
    if (evidence.echoRisk === "high") {
      return this.ignore(evidence, "echo_risk");
    }

    const control = exactControl(evidence.transcript);
    if (control && attentionScore(evidence, this.config) >= 0.45) {
      return {
        decisionId: evidence.decisionId,
        classification: "control",
        confidence: 1,
        reason: `deterministic_${control}`,
        explicitCommand: true,
        actionPermission: "forbidden",
        control,
      };
    }

    if (
      evidence.overlap &&
      evidence.speechDurationMs <= this.config.backchannelMaxMs &&
      !evidence.continuationObserved &&
      evidence.backchannelAcousticConfidence >= 0.65 &&
      (evidence.nonLexical || isLexicalBackchannel(evidence.transcript))
    ) {
      return {
        decisionId: evidence.decisionId,
        classification: "backchannel",
        confidence: 0.9,
        reason: evidence.nonLexical
          ? "short_nonlexical_overlap"
          : "short_lexical_overlap",
        explicitCommand: false,
        actionPermission: "forbidden",
      };
    }

    const attention = attentionScore(evidence, this.config);
    if (!evidence.engagedSession || attention < this.config.minimumAttention) {
      return this.ignore(evidence, "ambient_attention");
    }
    const explicitCommand =
      evidence.explicitCommandConfidence >=
      this.config.explicitCommandThreshold;
    return {
      decisionId: evidence.decisionId,
      classification: "conversation",
      confidence: clamp01(
        0.55 * attention + 0.45 * evidence.directedSpeechConfidence,
      ),
      reason: explicitCommand
        ? "engaged_explicit_command"
        : "engaged_conversation",
      explicitCommand,
      actionPermission: explicitCommand
        ? "candidate_only"
        : "forbidden",
    };
  }

  private ignore(
    evidence: CommittedTurnIntentEvidence,
    reason: string,
  ): TurnIntentAdjudication {
    return {
      decisionId: evidence.decisionId,
      classification: "ignore",
      confidence: 1,
      reason,
      explicitCommand: false,
      actionPermission: "forbidden",
    };
  }
}

function attentionScore(
  evidence: CommittedTurnIntentEvidence,
  config: IntentAdjudicatorConfig,
): number {
  const recentPrompt =
    evidence.recentAssistantPromptMs !== undefined &&
    evidence.recentAssistantPromptMs >= 0 &&
    evidence.recentAssistantPromptMs <= config.recentPromptWindowMs;
  return clamp01(
    (evidence.engagedSession ? 0.3 : 0) +
      (evidence.foregroundInteraction ? 0.3 : 0) +
      (recentPrompt ? 0.2 : 0) +
      0.35 * evidence.directedSpeechConfidence,
  );
}

function exactControl(text: string): "mute" | "stop" | undefined {
  const normalized = normalize(text);
  if (
    normalized === "mute" ||
    normalized === "mute microphone" ||
    normalized === "mute the microphone" ||
    normalized === "stop listening"
  ) {
    return "mute";
  }
  if (
    normalized === "stop" ||
    normalized === "stop speaking" ||
    normalized === "be quiet" ||
    normalized === "cancel that"
  ) {
    return "stop";
  }
  return undefined;
}

function isLexicalBackchannel(text: string): boolean {
  return new Set([
    "mm hm",
    "mhm",
    "uh huh",
    "yeah",
    "yep",
    "right",
    "okay",
    "ok",
  ]).has(normalize(text));
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function validateEvidence(evidence: CommittedTurnIntentEvidence): void {
  if (
    !evidence ||
    typeof evidence.decisionId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(evidence.decisionId) ||
    typeof evidence.committed !== "boolean" ||
    typeof evidence.transcript !== "string" ||
    evidence.transcript.length > 16_000 ||
    (!evidence.nonLexical && evidence.transcript.trim().length === 0) ||
    typeof evidence.transcriptStable !== "boolean" ||
    typeof evidence.overlap !== "boolean" ||
    !Number.isFinite(evidence.speechDurationMs) ||
    evidence.speechDurationMs < 0 ||
    typeof evidence.continuationObserved !== "boolean" ||
    typeof evidence.nonLexical !== "boolean" ||
    !isProbability(evidence.backchannelAcousticConfidence) ||
    !["low", "uncertain", "high"].includes(evidence.echoRisk) ||
    typeof evidence.engagedSession !== "boolean" ||
    typeof evidence.foregroundInteraction !== "boolean" ||
    (evidence.recentAssistantPromptMs !== undefined &&
      (!Number.isFinite(evidence.recentAssistantPromptMs) ||
        evidence.recentAssistantPromptMs < 0)) ||
    !isProbability(evidence.directedSpeechConfidence) ||
    !isProbability(evidence.explicitCommandConfidence) ||
    (evidence.language !== undefined &&
      (typeof evidence.language !== "string" ||
        evidence.language.length > 32))
  ) {
    throw new Error("Invalid committed turn intent evidence");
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
