export interface VoiceFeatureFlags {
  eventOrchestration: boolean;
  audioWorkletCapture: boolean;
  neuralVad: boolean;
  streamingStt: boolean;
  cloudStt: boolean;
  unifiedSpeaker: boolean;
  cloudTts: boolean;
  naturalBargeIn: boolean;
}

/**
 * Phase gates are independent and default off. This preserves the pre-
 * orchestration voice path until a later phase explicitly enables a slice.
 */
export const DEFAULT_VOICE_FEATURE_FLAGS: VoiceFeatureFlags = {
  eventOrchestration: false,
  audioWorkletCapture: false,
  neuralVad: false,
  streamingStt: false,
  cloudStt: false,
  unifiedSpeaker: false,
  cloudTts: false,
  naturalBargeIn: false,
};

export function normalizeVoiceFeatureFlags(
  value: unknown,
): VoiceFeatureFlags {
  const input =
    value && typeof value === "object"
      ? (value as Partial<Record<keyof VoiceFeatureFlags, unknown>>)
      : {};
  const normalized = { ...DEFAULT_VOICE_FEATURE_FLAGS };
  for (const key of Object.keys(normalized) as Array<keyof VoiceFeatureFlags>) {
    if (typeof input[key] === "boolean") normalized[key] = input[key];
  }
  return normalized;
}

/** Temporary cross-process identity carried while the event bus is phased in. */
export interface VoiceTurnContext {
  traceId: string;
  sessionId: string;
  turnId: number;
  generation: number;
  turnStartedAtMs: number;
}

export interface VoiceCapturePayload {
  pcm: Float32Array;
  traceId: string;
  captureStartedAtMs: number;
  endpointAtMs: number;
}
