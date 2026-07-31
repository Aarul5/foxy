export interface VoiceFeatureFlags {
  v3ShadowSession: boolean;
  v3ContinuousMedia: boolean;
  v3SemanticTurn: boolean;
  v3ProviderEffects: boolean;
  v3HeardState: boolean;
  v3ReadActions: boolean;
  v3WriteActions: boolean;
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
 * V3 is the default local voice architecture. Cloud data flow, structured
 * tools, and autonomous actions remain separately consented/default-off.
 * The legacy path is available only when these rollout flags are explicitly
 * disabled as a rollback.
 */
export const DEFAULT_VOICE_FEATURE_FLAGS: VoiceFeatureFlags = {
  v3ShadowSession: false,
  v3ContinuousMedia: true,
  v3SemanticTurn: true,
  v3ProviderEffects: true,
  v3HeardState: false,
  v3ReadActions: false,
  v3WriteActions: false,
  eventOrchestration: true,
  audioWorkletCapture: true,
  neuralVad: true,
  streamingStt: true,
  cloudStt: false,
  unifiedSpeaker: false,
  cloudTts: false,
  naturalBargeIn: true,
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

export type VoiceV3PrivacyMode = "muted" | "local_monitor" | "engaged";
export type VoiceV3DeviceLifecycle = "closed" | "open" | "faulted";
export type VoiceV3DeviceTransport = "stopped" | "starting" | "live";
export type VoiceV3DeviceErrorCategory =
  | "permission-denied"
  | "permission-revoked"
  | "device-removed"
  | "processor-error"
  | "capture-start-failed";

/**
 * Authoritative main-to-renderer media-edge command. A V3 engaged session is
 * live immediately; it does not depend on a wake-word or trigger window.
 */
export interface VoiceV3DeviceCommand {
  schemaVersion: 3;
  commandId: string;
  sessionId: string | null;
  desired: "open" | "closed";
  privacyMode: VoiceV3PrivacyMode;
  occurredAtMs: number;
  reason: string;
}

/**
 * Content-free renderer acknowledgement. Raw frames remain at the renderer
 * edge until a later, separately gated semantic-turn phase owns their egress.
 */
export interface VoiceV3DeviceAck {
  schemaVersion: 3;
  commandId: string;
  sessionId: string | null;
  lifecycle: VoiceV3DeviceLifecycle;
  transport: VoiceV3DeviceTransport;
  privacyMode: VoiceV3PrivacyMode;
  mediaEpoch: number;
  deviceEpoch: number;
  highestSourceSample: number;
  occurredAtMs: number;
  errorCategory?: VoiceV3DeviceErrorCategory;
}

/** Content-free local acoustic features; no PCM or transcript crosses here. */
export interface VoiceV3AcousticEvidence {
  schemaVersion: 3;
  sessionId: string;
  mediaEpoch: number;
  deviceEpoch: number;
  sourceSampleStart: number;
  sourceSampleEnd: number;
  durationMs: number;
  rms: number;
  speechProbability: number;
  echoRisk: "low" | "uncertain" | "high";
  assistantSpeaking: boolean;
  occurredAtMs: number;
}

export type VoiceV3PlaybackAckConfidence =
  | "device_ack"
  | "scheduler_estimate"
  | "unknown";

export interface VoiceV3ScheduledAudioIdentity {
  sessionId: string;
  turnId: string;
  generationId: number;
  utteranceId: string;
  chunkSequence: number;
  sourceSampleRate: number;
  sourceSampleStart: number;
  sourceSampleCount: number;
  contentHash: string;
  deviceEpoch: number;
}

/** Content-free renderer report of samples that reached the output graph. */
export interface VoiceV3PlaybackAcknowledgement {
  schemaVersion: 3;
  acknowledgementId: string;
  acknowledgementSequence: number;
  type: "started" | "progress" | "stopped";
  sessionId: string;
  turnId: string;
  generationId: number;
  utteranceId: string;
  chunkSequence: number;
  deviceEpoch: number;
  contentHash: string;
  highestContiguousSample: number;
  confidence: VoiceV3PlaybackAckConfidence;
  occurredAtMs: number;
  reason?: string;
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
