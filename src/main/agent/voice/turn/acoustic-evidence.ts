import type { VoiceV3AcousticEvidence } from "../../../../shared/voice-orchestration";
import type { SemanticAcousticFrame } from "./semantic-turn-detector";

/**
 * Trust-boundary projection for renderer VAD evidence. Unknown keys,
 * including any attempted audio/content field, are discarded.
 */
export function sanitizeVoiceV3AcousticEvidence(
  value: unknown,
): VoiceV3AcousticEvidence | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  if (
    input.schemaVersion !== 3 ||
    typeof input.sessionId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.sessionId) ||
    !boundedInteger(input.mediaEpoch) ||
    !boundedInteger(input.deviceEpoch) ||
    !boundedInteger(input.sourceSampleStart) ||
    !boundedInteger(input.sourceSampleEnd) ||
    input.sourceSampleEnd <= input.sourceSampleStart ||
    typeof input.durationMs !== "number" ||
    !Number.isFinite(input.durationMs) ||
    input.durationMs <= 0 ||
    input.durationMs > 100 ||
    input.sourceSampleEnd - input.sourceSampleStart !==
      Math.round(input.durationMs * 16) ||
    typeof input.rms !== "number" ||
    !Number.isFinite(input.rms) ||
    input.rms < 0 ||
    input.rms > 4 ||
    !probability(input.speechProbability) ||
    (input.echoRisk !== "low" &&
      input.echoRisk !== "uncertain" &&
      input.echoRisk !== "high") ||
    typeof input.assistantSpeaking !== "boolean" ||
    !boundedInteger(input.occurredAtMs)
  ) {
    return undefined;
  }
  return {
    schemaVersion: 3,
    sessionId: input.sessionId,
    mediaEpoch: input.mediaEpoch,
    deviceEpoch: input.deviceEpoch,
    sourceSampleStart: input.sourceSampleStart,
    sourceSampleEnd: input.sourceSampleEnd,
    durationMs: input.durationMs,
    rms: input.rms,
    speechProbability: input.speechProbability,
    echoRisk: input.echoRisk,
    assistantSpeaking: input.assistantSpeaking,
    occurredAtMs: input.occurredAtMs,
  };
}

export function toSemanticAcousticFrame(
  evidence: VoiceV3AcousticEvidence,
): SemanticAcousticFrame {
  return {
    sessionId: evidence.sessionId,
    mediaEpoch: evidence.mediaEpoch,
    deviceEpoch: evidence.deviceEpoch,
    sourceSampleStart: evidence.sourceSampleStart,
    sourceSampleEnd: evidence.sourceSampleEnd,
    durationMs: evidence.durationMs,
    rms: evidence.rms,
    speechProbability: evidence.speechProbability,
    echoRisk: evidence.echoRisk,
    assistantSpeaking: evidence.assistantSpeaking,
    occurredAtMs: evidence.occurredAtMs,
  };
}

function boundedInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function probability(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}
