import type { VoiceTurnContext } from "../../../../shared/voice-orchestration";
import type { VoiceProviderErrorCategory } from "./errors";

export type VoiceProviderKind = "stt" | "tts";
export type VoiceProviderLocality = "local" | "cloud";
export type VoiceAudioEncoding =
  | "pcm_s16le"
  | "pcm_f32le"
  | "wav"
  | "opus";

export interface VoiceProviderVoice {
  id: string;
  locale: string;
  styles?: string[];
}

export interface VoiceProviderCapabilities {
  id: string;
  kind: VoiceProviderKind;
  locality: VoiceProviderLocality;
  streaming: boolean;
  cancellable: boolean;
  languages: string[];
  sampleRates: number[];
  encodings: VoiceAudioEncoding[];
  partialTranscripts?: boolean;
  wordTimestamps?: boolean;
  voices?: VoiceProviderVoice[];
  supportsResume: boolean;
}

export type VoiceProviderHealthState =
  | "healthy"
  | "warming"
  | "degraded"
  | "unavailable"
  | "authentication-required"
  | "rate-limited";

export interface VoiceProviderHealth {
  providerId: string;
  kind: VoiceProviderKind;
  state: VoiceProviderHealthState;
  checkedAtMs: number;
  reason?: string;
  retryAtMs?: number;
}

/** Numeric billing/performance data only; never transcript or audio content. */
export interface VoiceProviderUsage {
  audioInputMs?: number;
  audioOutputMs?: number;
  characters?: number;
  bytesSent?: number;
  bytesReceived?: number;
  costMicros?: number;
}

export type VoiceProviderOperation = "health" | "stt" | "tts";
export type VoiceProviderOutcome = "success" | "cancelled" | "error";

export interface VoiceProviderTelemetry {
  providerId: string;
  kind: VoiceProviderKind;
  locality: VoiceProviderLocality;
  operation: VoiceProviderOperation;
  outcome: VoiceProviderOutcome;
  traceId: string;
  sessionId: string;
  turnId: number;
  generation: number;
  elapsedMs: number;
  firstOutputMs?: number;
  outputCount: number;
  lateOutputCount: number;
  errorCategory?: string;
  usage?: VoiceProviderUsage;
}

export interface VoiceAudioInputFrame {
  sequence: number;
  timestampMs: number;
  durationMs: number;
  sampleRate: number;
  channels: number;
  encoding: Extract<VoiceAudioEncoding, "pcm_s16le" | "pcm_f32le">;
  data: Uint8Array;
}

export interface SttInput {
  context: VoiceTurnContext;
  language?: string;
  frames: AsyncIterable<VoiceAudioInputFrame>;
}

export type SttTranscriptEventType =
  | "partial"
  | "stable"
  | "revision"
  | "final";

export interface SttTranscriptEvent {
  type: SttTranscriptEventType;
  context: VoiceTurnContext;
  sequence: number;
  transcript: string;
  stability?: number;
  language?: string;
  revisesStablePrefix?: boolean;
  usage?: VoiceProviderUsage;
}

export interface SttUsageEvent {
  type: "usage";
  context: VoiceTurnContext;
  sequence: number;
  usage: VoiceProviderUsage;
}

export interface SttErrorEvent {
  type: "error";
  context: VoiceTurnContext;
  sequence: number;
  error: {
    category: VoiceProviderErrorCategory;
    retryable: boolean;
    retryAfterMs?: number;
    statusCode?: number;
  };
}

export type SttEvent = SttTranscriptEvent | SttUsageEvent | SttErrorEvent;

export interface SpeechPlan {
  context: VoiceTurnContext;
  segmentId: string;
  text: string;
  voiceId: string;
  locale?: string;
  speed?: number;
  style?: string;
}

export interface AudioFrame {
  type: "audio";
  context: VoiceTurnContext;
  segmentId: string;
  sequence: number;
  timestampMs: number;
  durationMs: number;
  sampleRate: number;
  channels: number;
  encoding: VoiceAudioEncoding;
  data: Uint8Array;
  final: boolean;
  usage?: VoiceProviderUsage;
}

export interface VoiceProviderBase {
  readonly capabilities: VoiceProviderCapabilities;
  checkHealth(
    context: VoiceTurnContext,
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth>;
}

export interface StreamingStt extends VoiceProviderBase {
  readonly capabilities: VoiceProviderCapabilities & { kind: "stt" };
  start(input: SttInput, signal: AbortSignal): AsyncIterable<SttEvent>;
}

export interface StreamingTts extends VoiceProviderBase {
  readonly capabilities: VoiceProviderCapabilities & { kind: "tts" };
  synthesize(input: SpeechPlan, signal: AbortSignal): AsyncIterable<AudioFrame>;
}

export interface SequencedProviderOutput {
  context: VoiceTurnContext;
  sequence: number;
  usage?: VoiceProviderUsage;
}
