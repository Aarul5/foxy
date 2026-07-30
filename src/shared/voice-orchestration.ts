export interface VoiceFeatureFlags {
  v3ShadowSession: boolean;
  eventOrchestration: boolean;
  audioWorkletCapture: boolean;
  neuralVad: boolean;
  streamingStt: boolean;
  cloudStt: boolean;
  unifiedSpeaker: boolean;
  cloudTts: boolean;
  naturalBargeIn: boolean;
  structuredTools: boolean;
  autoProviderSelection: boolean;
}

/**
 * Phase gates are independent and default off. This preserves the pre-
 * orchestration voice path until a later phase explicitly enables a slice.
 */
export const DEFAULT_VOICE_FEATURE_FLAGS: VoiceFeatureFlags = {
  v3ShadowSession: false,
  eventOrchestration: false,
  audioWorkletCapture: false,
  neuralVad: false,
  streamingStt: false,
  cloudStt: false,
  unifiedSpeaker: false,
  cloudTts: false,
  naturalBargeIn: false,
  structuredTools: false,
  autoProviderSelection: false,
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

export interface VoiceCaptureAudioFrame {
  sequence: number;
  timestampMs: number;
  durationMs: number;
  sampleRate: 16000;
  channels: 1;
  rms: number;
  clippedSamples: number;
  data: Float32Array;
}

export interface VoiceCaptureFramePayload extends VoiceCaptureAudioFrame {
  traceId: string;
}

export interface VoiceCaptureStreamEndPayload {
  traceId: string;
  captureStartedAtMs: number;
  endpointAtMs: number;
}

export interface VoiceCaptureStreamCancelPayload {
  traceId: string;
  reason: "no-speech" | "capture-failed" | "capture-unavailable" | "user-cancel";
}

export interface VoiceSttEndpointHint {
  traceId: string;
  stability: number;
  incompletePhrase: boolean;
  revision: boolean;
}

export interface VoiceRemoteAudioState {
  active: boolean;
  kind?: "stt" | "tts";
  providerId?: string;
  traceId?: string;
}

export type AuthoritativeVoiceState =
  | "idle"
  | "listening"
  | "thinking"
  | "executing_tool"
  | "speaking"
  | "interrupted";

export type RendererVoiceState = "idle" | "recording" | "thinking" | "speaking";

export interface VoiceStateSnapshot {
  state: AuthoritativeVoiceState;
  rendererState: RendererVoiceState;
  traceId: string;
  sessionId: string;
  turnId: number;
  generation: number;
  enteredAtMs: number;
  invalidTransitionCount: number;
}

export function rendererVoiceState(
  state: AuthoritativeVoiceState,
): RendererVoiceState {
  switch (state) {
    case "listening":
      return "recording";
    case "thinking":
    case "executing_tool":
      return "thinking";
    case "speaking":
      return "speaking";
    case "interrupted":
    case "idle":
      return "idle";
  }
}

export type VoicePlaybackEventType = "started" | "completed" | "flushed";

export interface VoicePlaybackEventPayload {
  type: VoicePlaybackEventType;
  turnId?: number;
  generation?: number;
  segmentId?: string;
  followUp?: boolean;
  occurredAtMs: number;
}

export interface VoiceStopSpeakingPayload {
  /** Flush old playback without cancelling a foreground recording that has
   * already started as the replacement turn. */
  preserveCapture?: boolean;
  reason?: string;
}

export type VoiceCaptureTrigger = "manual" | "hands-free";

export interface VoiceTogglePayload {
  trigger?: VoiceCaptureTrigger;
}

export interface VoiceAbortPayload {
  /** A renderer capture is being opened as the replacement turn. Flush old
   * playback without sending a second stop that tears down that capture. */
  preserveCapture?: boolean;
}

export type VoiceBehaviorAttribute = string | number | boolean;

/** Content-free renderer/main behavior event persisted by the voice audit. */
export interface VoiceBehaviorEventPayload {
  name: string;
  occurredAtMs: number;
  traceId?: string;
  state?: RendererVoiceState | AuthoritativeVoiceState;
  attributes?: Record<string, VoiceBehaviorAttribute>;
}
