import type {
  SemanticAcousticFrame,
  SemanticTranscriptRevision,
  SemanticTurnDetector,
  SemanticTurnDetectorSnapshot,
  SemanticTurnSignal,
} from "./semantic-turn-detector";

export interface BaselineSemanticTurnConfig {
  speechStartProbability: number;
  speechEndProbability: number;
  speechStartFrames: number;
  minSpeechMs: number;
  endpointCandidateSilenceMs: number;
  stableCompleteSilenceMs: number;
  unstableSilenceMs: number;
  incompletePhraseSilenceMs: number;
  noTranscriptSilenceMs: number;
  maxCandidateMs: number;
  rmsFallbackThreshold: number;
}

export const DEFAULT_BASELINE_SEMANTIC_TURN: BaselineSemanticTurnConfig = {
  speechStartProbability: 0.65,
  speechEndProbability: 0.35,
  speechStartFrames: 4,
  minSpeechMs: 240,
  endpointCandidateSilenceMs: 400,
  stableCompleteSilenceMs: 650,
  unstableSilenceMs: 1_400,
  incompletePhraseSilenceMs: 2_200,
  noTranscriptSilenceMs: 2_600,
  maxCandidateMs: 60_000,
  rmsFallbackThreshold: 0.018,
};

interface Candidate {
  id: string;
  deviceEpoch: number;
  firstSample: number;
  speechDurationMs: number;
  totalDurationMs: number;
  silenceDurationMs: number;
  endpointCandidate: boolean;
  endpointRevisionId: string | null;
  overlap: boolean;
  echoRisk: SemanticAcousticFrame["echoRisk"];
  transcript: SemanticTranscriptRevision | null;
}

export class BaselineSemanticTurnDetector implements SemanticTurnDetector {
  private candidate: Candidate | null = null;
  private attackFrames = 0;
  private attackFirstSample = 0;
  private attackDeviceEpoch = 0;
  private attackOverlap = false;
  private attackEchoRisk: SemanticAcousticFrame["echoRisk"] = "low";
  private sequence = 0;

  constructor(
    private readonly createId: () => string,
    private readonly config: BaselineSemanticTurnConfig = DEFAULT_BASELINE_SEMANTIC_TURN,
  ) {}

  observeFrame(frame: SemanticAcousticFrame): SemanticTurnSignal[] {
    validateFrame(frame);
    const signals: SemanticTurnSignal[] = [];
    const probableSpeech =
      frame.echoRisk !== "high" &&
      (frame.speechProbability >= this.config.speechStartProbability ||
        (frame.speechProbability > this.config.speechEndProbability &&
          frame.rms >= this.config.rmsFallbackThreshold));

    if (!this.candidate) {
      if (!probableSpeech) {
        this.clearAttack();
        return signals;
      }
      if (this.attackFrames === 0) {
        this.attackFirstSample = frame.sourceSampleStart;
        this.attackDeviceEpoch = frame.deviceEpoch;
        this.attackOverlap = frame.assistantSpeaking;
        this.attackEchoRisk = frame.echoRisk;
      } else if (frame.deviceEpoch !== this.attackDeviceEpoch) {
        this.clearAttack();
        return this.observeFrame(frame);
      }
      this.attackFrames++;
      if (this.attackFrames < this.config.speechStartFrames) return signals;
      const id = boundedId(this.createId(), ++this.sequence);
      this.candidate = {
        id,
        deviceEpoch: frame.deviceEpoch,
        firstSample: this.attackFirstSample,
        speechDurationMs: this.attackFrames * frame.durationMs,
        totalDurationMs: this.attackFrames * frame.durationMs,
        silenceDurationMs: 0,
        endpointCandidate: false,
        endpointRevisionId: null,
        overlap: this.attackOverlap || frame.assistantSpeaking,
        echoRisk: this.attackEchoRisk,
        transcript: null,
      };
      this.clearAttack();
      signals.push({
        kind: "speech_candidate_started",
        candidateId: id,
        deviceEpoch: frame.deviceEpoch,
        sourceSample: this.candidate.firstSample,
        echoRisk: this.candidate.echoRisk,
        overlap: this.candidate.overlap,
      });
      return signals;
    }

    if (frame.deviceEpoch !== this.candidate.deviceEpoch) {
      return this.reset("reset");
    }
    this.candidate.totalDurationMs += frame.durationMs;
    if (probableSpeech) {
      this.candidate.speechDurationMs += frame.durationMs;
      this.candidate.silenceDurationMs = 0;
      if (this.candidate.endpointCandidate) {
        signals.push({
          kind: "endpoint_revoked",
          candidateId: this.candidate.id,
          reason: "speech_resumed",
        });
        this.candidate.endpointCandidate = false;
        this.candidate.endpointRevisionId = null;
      }
    } else if (
      frame.speechProbability <= this.config.speechEndProbability ||
      frame.echoRisk === "high"
    ) {
      this.candidate.silenceDurationMs += frame.durationMs;
    }

    if (
      !this.candidate.endpointCandidate &&
      this.candidate.speechDurationMs >= this.config.minSpeechMs &&
      this.candidate.silenceDurationMs >=
        this.config.endpointCandidateSilenceMs
    ) {
      this.candidate.endpointCandidate = true;
      this.candidate.endpointRevisionId =
        this.candidate.transcript?.revisionId ?? null;
      signals.push({
        kind: "endpoint_candidate",
        candidateId: this.candidate.id,
        ...(this.candidate.transcript
          ? {
              transcriptRevisionId: this.candidate.transcript.revisionId,
              confidence: endpointConfidence(this.candidate.transcript),
            }
          : { confidence: 0.35 }),
      });
    }

    if (this.candidate.totalDurationMs >= this.config.maxCandidateMs) {
      signals.push(...this.commitOrDiscard("max_duration"));
      return signals;
    }
    signals.push(...this.maybeCommit());
    return signals;
  }

  observeTranscript(
    revision: SemanticTranscriptRevision,
  ): SemanticTurnSignal[] {
    validateRevision(revision);
    if (!this.candidate || revision.candidateId !== this.candidate.id) return [];
    const signals: SemanticTurnSignal[] = [];
    if (
      this.candidate.endpointCandidate &&
      this.candidate.endpointRevisionId &&
      this.candidate.endpointRevisionId !== revision.revisionId
    ) {
      signals.push({
        kind: "endpoint_revoked",
        candidateId: this.candidate.id,
        reason: "transcript_revised",
      });
      signals.push({
        kind: "endpoint_candidate",
        candidateId: this.candidate.id,
        transcriptRevisionId: revision.revisionId,
        confidence: endpointConfidence(revision),
      });
      this.candidate.endpointRevisionId = revision.revisionId;
    }
    this.candidate.transcript = { ...revision };
    signals.push(...this.maybeCommit());
    return signals;
  }

  manualCommit(candidateId: string): SemanticTurnSignal[] {
    if (!this.candidate || this.candidate.id !== candidateId) return [];
    return this.commitOrDiscard("manual");
  }

  reset(reason = "reset"): SemanticTurnSignal[] {
    const candidate = this.candidate;
    this.candidate = null;
    this.clearAttack();
    return candidate
      ? [
          {
            kind: "candidate_discarded",
            candidateId: candidate.id,
            reason:
              reason === "echo" || reason === "too_short"
                ? reason
                : "reset",
          },
        ]
      : [];
  }

  snapshot(): SemanticTurnDetectorSnapshot {
    return {
      candidateId: this.candidate?.id ?? null,
      deviceEpoch: this.candidate?.deviceEpoch ?? null,
      speechDurationMs: this.candidate?.speechDurationMs ?? 0,
      silenceDurationMs: this.candidate?.silenceDurationMs ?? 0,
      endpointCandidate: this.candidate?.endpointCandidate ?? false,
      transcriptRevisionId:
        this.candidate?.transcript?.revisionId ?? null,
      incompletePhrase:
        this.candidate?.transcript?.incompletePhrase ?? false,
      overlap: this.candidate?.overlap ?? false,
    };
  }

  private maybeCommit(): SemanticTurnSignal[] {
    const candidate = this.candidate;
    if (!candidate?.endpointCandidate) return [];
    const transcript = candidate.transcript;
    const required = !transcript
      ? this.config.noTranscriptSilenceMs
      : transcript.incompletePhrase
        ? this.config.incompletePhraseSilenceMs
        : transcript.final || transcript.stability >= 0.85
          ? this.config.stableCompleteSilenceMs
          : this.config.unstableSilenceMs;
    if (candidate.silenceDurationMs < required) return [];
    if (!transcript) return this.commitOrDiscard("stable_complete");
    return this.commitOrDiscard(
      transcript.final ? "final" : "stable_complete",
    );
  }

  private commitOrDiscard(
    reason: Extract<
      SemanticTurnSignal,
      { kind: "endpoint_committed" }
    >["reason"],
  ): SemanticTurnSignal[] {
    const candidate = this.candidate;
    if (!candidate) return [];
    this.candidate = null;
    if (candidate.echoRisk === "high") {
      return [
        {
          kind: "candidate_discarded",
          candidateId: candidate.id,
          reason: "echo",
        },
      ];
    }
    if (candidate.speechDurationMs < this.config.minSpeechMs) {
      return [
        {
          kind: "candidate_discarded",
          candidateId: candidate.id,
          reason: "too_short",
        },
      ];
    }
    if (!candidate.transcript) {
      return [
        {
          kind: "candidate_discarded",
          candidateId: candidate.id,
          reason: "no_transcript",
        },
      ];
    }
    return [
      {
        kind: "endpoint_committed",
        candidateId: candidate.id,
        transcriptRevisionId: candidate.transcript.revisionId,
        contentRef: candidate.transcript.contentRef,
        reason,
        speechDurationMs: candidate.speechDurationMs,
        overlap: candidate.overlap,
      },
    ];
  }

  private clearAttack(): void {
    this.attackFrames = 0;
    this.attackFirstSample = 0;
    this.attackDeviceEpoch = 0;
    this.attackOverlap = false;
    this.attackEchoRisk = "low";
  }
}

function endpointConfidence(revision: SemanticTranscriptRevision): number {
  const completeness = revision.incompletePhrase ? 0.45 : 0.9;
  return clamp01(
    0.6 * revision.stability +
      0.25 * completeness +
      (revision.final ? 0.15 : 0),
  );
}

function validateFrame(frame: SemanticAcousticFrame): void {
  if (
    !frame ||
    typeof frame.sessionId !== "string" ||
    frame.sessionId.length < 1 ||
    frame.sessionId.length > 160 ||
    !boundedInteger(frame.mediaEpoch) ||
    !boundedInteger(frame.deviceEpoch) ||
    !boundedInteger(frame.sourceSampleStart) ||
    !boundedInteger(frame.sourceSampleEnd) ||
    frame.sourceSampleEnd <= frame.sourceSampleStart ||
    !Number.isFinite(frame.durationMs) ||
    frame.durationMs <= 0 ||
    frame.durationMs > 100 ||
    frame.sourceSampleEnd - frame.sourceSampleStart !==
      Math.round(frame.durationMs * 16) ||
    !Number.isFinite(frame.rms) ||
    frame.rms < 0 ||
    !isProbability(frame.speechProbability) ||
    !["low", "uncertain", "high"].includes(frame.echoRisk) ||
    typeof frame.assistantSpeaking !== "boolean" ||
    !boundedInteger(frame.occurredAtMs)
  ) {
    throw new Error("Invalid semantic acoustic frame");
  }
}

function validateRevision(revision: SemanticTranscriptRevision): void {
  if (
    !revision ||
    !isId(revision.candidateId) ||
    !isId(revision.revisionId) ||
    !isId(revision.contentRef) ||
    !isProbability(revision.stability) ||
    typeof revision.incompletePhrase !== "boolean" ||
    typeof revision.final !== "boolean" ||
    !isProbability(revision.directedSpeechConfidence) ||
    !isProbability(revision.explicitCommandConfidence) ||
    (revision.language !== undefined &&
      (typeof revision.language !== "string" ||
        revision.language.length > 32))
  ) {
    throw new Error("Invalid semantic transcript revision");
  }
}

function boundedInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isProbability(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  );
}

function boundedId(value: string, fallback: number): string {
  return isId(value) ? value : `semantic-candidate-${fallback}`;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
