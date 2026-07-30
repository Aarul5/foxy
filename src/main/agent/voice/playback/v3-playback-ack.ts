import type { VoiceV3PlaybackAcknowledgement } from "../../../../shared/voice-orchestration";

/** Strict content-free IPC sanitizer for renderer playback acknowledgments. */
export function sanitizeVoiceV3PlaybackAcknowledgement(
  value: unknown,
): VoiceV3PlaybackAcknowledgement | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const input = value as Record<string, unknown>;
  if (
    input.schemaVersion !== 3 ||
    !isId(input.acknowledgementId) ||
    !isNonNegativeInteger(input.acknowledgementSequence) ||
    (input.type !== "started" &&
      input.type !== "progress" &&
      input.type !== "stopped") ||
    !isId(input.sessionId) ||
    !isId(input.turnId) ||
    !isNonNegativeInteger(input.generationId) ||
    !isId(input.utteranceId) ||
    !isNonNegativeInteger(input.chunkSequence) ||
    !isNonNegativeInteger(input.deviceEpoch) ||
    typeof input.contentHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.contentHash) ||
    !isNonNegativeInteger(input.highestContiguousSample) ||
    (input.confidence !== "device_ack" &&
      input.confidence !== "scheduler_estimate" &&
      input.confidence !== "unknown") ||
    !isNonNegativeInteger(input.occurredAtMs) ||
    (input.type === "stopped"
      ? !isReason(input.reason)
      : input.reason !== undefined)
  ) {
    return undefined;
  }
  return {
    schemaVersion: 3,
    acknowledgementId: input.acknowledgementId,
    acknowledgementSequence: input.acknowledgementSequence,
    type: input.type,
    sessionId: input.sessionId,
    turnId: input.turnId,
    generationId: input.generationId,
    utteranceId: input.utteranceId,
    chunkSequence: input.chunkSequence,
    deviceEpoch: input.deviceEpoch,
    contentHash: input.contentHash,
    highestContiguousSample: input.highestContiguousSample,
    confidence: input.confidence,
    occurredAtMs: input.occurredAtMs,
    ...(input.type === "stopped"
      ? { reason: input.reason as string }
      : {}),
  };
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isReason(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 256
  );
}
