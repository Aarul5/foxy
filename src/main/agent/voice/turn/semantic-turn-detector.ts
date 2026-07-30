export type SemanticEchoRisk = "low" | "uncertain" | "high";

export interface SemanticAcousticFrame {
  sessionId: string;
  mediaEpoch: number;
  deviceEpoch: number;
  sourceSampleStart: number;
  sourceSampleEnd: number;
  durationMs: number;
  rms: number;
  speechProbability: number;
  echoRisk: SemanticEchoRisk;
  assistantSpeaking: boolean;
  occurredAtMs: number;
}

export interface SemanticTranscriptRevision {
  candidateId: string;
  revisionId: string;
  contentRef: string;
  stability: number;
  incompletePhrase: boolean;
  final: boolean;
  directedSpeechConfidence: number;
  explicitCommandConfidence: number;
  language?: string;
}

export type SemanticTurnSignal =
  | {
      kind: "speech_candidate_started";
      candidateId: string;
      deviceEpoch: number;
      sourceSample: number;
      echoRisk: SemanticEchoRisk;
      overlap: boolean;
    }
  | {
      kind: "endpoint_candidate";
      candidateId: string;
      transcriptRevisionId?: string;
      confidence: number;
    }
  | {
      kind: "endpoint_revoked";
      candidateId: string;
      reason: "speech_resumed" | "transcript_revised";
    }
  | {
      kind: "endpoint_committed";
      candidateId: string;
      transcriptRevisionId: string;
      contentRef: string;
      reason: "stable_complete" | "final" | "manual" | "max_duration";
      speechDurationMs: number;
      overlap: boolean;
    }
  | {
      kind: "candidate_discarded";
      candidateId: string;
      reason: "no_transcript" | "echo" | "too_short" | "reset";
    };

export interface SemanticTurnDetector {
  observeFrame(frame: SemanticAcousticFrame): SemanticTurnSignal[];
  observeTranscript(
    revision: SemanticTranscriptRevision,
  ): SemanticTurnSignal[];
  manualCommit(candidateId: string): SemanticTurnSignal[];
  reset(reason?: string): SemanticTurnSignal[];
  snapshot(): SemanticTurnDetectorSnapshot;
}

export interface SemanticTurnDetectorSnapshot {
  candidateId: string | null;
  deviceEpoch: number | null;
  speechDurationMs: number;
  silenceDurationMs: number;
  endpointCandidate: boolean;
  transcriptRevisionId: string | null;
  incompletePhrase: boolean;
  overlap: boolean;
}
