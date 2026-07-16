import { guardProviderStream } from "../../stream-guard";
import {
  cancelledProviderError,
  VoiceProviderError,
  type VoiceProviderErrorCategory,
} from "../../errors";
import type {
  AudioFrame,
  SpeechPlan,
  StreamingTts,
  VoiceProviderCapabilities,
  VoiceProviderHealth,
  VoiceProviderTelemetry,
  VoiceProviderVoice,
} from "../../types";

export const OPENAI_STREAMING_TTS_PROVIDER_ID = "openai-streaming-tts";
export const OPENAI_STREAMING_TTS_MODEL = "gpt-4o-mini-tts";
export const OPENAI_TTS_DEFAULT_VOICE = "coral";
const DEFAULT_ENDPOINT = "https://api.openai.com/v1/audio/speech";
const MAX_TEXT_CHARACTERS = 4_096;
const MAX_AUDIO_BYTES = 16_777_216;
const PCM_SAMPLE_RATE = 24_000;
const PCM_CHANNELS = 1;
const MAX_FRAME_BYTES = 48_000;

export const OPENAI_TTS_VOICES: VoiceProviderVoice[] = [
  "alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx",
  "sage", "shimmer", "verse", "marin", "cedar",
].map((id) => ({ id, locale: "multilingual" }));

export interface OpenAiTtsProfile {
  profileId: string;
  apiKey: string;
  validationStatus: "untested" | "valid" | "invalid";
  endpoint?: string;
  configurationRevision?: number;
}

export interface OpenAiStreamingTtsOptions {
  resolveProfile: () => OpenAiTtsProfile | null;
  hasAssistantTextConsent: () => boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onTelemetry?: (event: VoiceProviderTelemetry) => void;
}

export class OpenAiStreamingTtsAdapter implements StreamingTts {
  readonly capabilities: VoiceProviderCapabilities & { kind: "tts" } = {
    id: OPENAI_STREAMING_TTS_PROVIDER_ID,
    kind: "tts",
    locality: "cloud",
    streaming: true,
    cancellable: true,
    languages: ["en", "en-US", "multilingual"],
    sampleRates: [PCM_SAMPLE_RATE],
    encodings: ["pcm_s16le"],
    voices: OPENAI_TTS_VOICES.map((voice) => ({ ...voice })),
    supportsResume: false,
  };

  constructor(private readonly options: OpenAiStreamingTtsOptions) {}

  async checkHealth(
    _context: SpeechPlan["context"],
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth> {
    if (signal.aborted)
      throw cancelledProviderError(OPENAI_STREAMING_TTS_PROVIDER_ID, "tts");
    const profile = this.options.resolveProfile();
    return {
      providerId: OPENAI_STREAMING_TTS_PROVIDER_ID,
      kind: "tts",
      state: !profile || profile.validationStatus === "invalid"
        ? "authentication-required"
        : profile.validationStatus === "valid"
          ? "healthy"
          : "degraded",
      checkedAtMs: (this.options.now ?? Date.now)(),
      reason: !profile
        ? "OpenAI credential profile is not configured"
        : profile.validationStatus === "invalid"
          ? "OpenAI credential profile is invalid"
          : profile.validationStatus === "untested"
            ? "OpenAI credential profile has not been validated"
            : undefined,
    };
  }

  synthesize(input: SpeechPlan, signal: AbortSignal): AsyncIterable<AudioFrame> {
    return guardProviderStream({
      capabilities: this.capabilities,
      context: input.context,
      signal,
      source: this.stream(input, signal),
      operation: "tts",
      isFinal: (frame) => frame.final,
      now: this.options.now,
      onTelemetry: this.options.onTelemetry,
    });
  }

  private async *stream(
    input: SpeechPlan,
    signal: AbortSignal,
  ): AsyncIterable<AudioFrame> {
    if (!this.options.hasAssistantTextConsent())
      throw providerError("configuration", "Cloud assistant-text consent is required");
    const profile = this.options.resolveProfile();
    if (!profile)
      throw providerError("authentication", "OpenAI credential profile is required");
    if (profile.validationStatus !== "valid")
      throw providerError("authentication", "OpenAI credential profile must be validated");
    const text = validateSpeakableSegment(input.text);
    const voice = validateVoice(input.voiceId);
    if (signal.aborted)
      throw cancelledProviderError(OPENAI_STREAMING_TTS_PROVIDER_ID, "tts");

    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(speechEndpoint(profile.endpoint), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${profile.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: OPENAI_STREAMING_TTS_MODEL,
          input: text,
          voice,
          instructions: prosodyInstructions(input.style, input.speed),
          response_format: "pcm",
        }),
        signal,
      });
    } catch (error) {
      if (signal.aborted)
        throw cancelledProviderError(OPENAI_STREAMING_TTS_PROVIDER_ID, "tts");
      throw providerError("network", "OpenAI speech request failed", true, error);
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* best effort */ }
      const category: VoiceProviderErrorCategory =
        response.status === 401 || response.status === 403
          ? "authentication"
          : response.status === 429
            ? "rate-limit"
            : response.status === 402
              ? "quota"
              : response.status >= 500
                ? "server"
                : "provider";
      throw providerError(
        category,
        "OpenAI speech synthesis failed",
        category === "rate-limit" || category === "server",
      );
    }
    if (!response.body)
      throw providerError("invalid-response", "OpenAI speech response had no body");

    const reader = response.body.getReader();
    let pending: Uint8Array | null = null;
    let carry: number | null = null;
    let sequence = 0;
    let totalBytes = 0;
    let timestampMs = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (signal.aborted)
          throw cancelledProviderError(OPENAI_STREAMING_TTS_PROVIDER_ID, "tts");
        if (done) break;
        if (!(value instanceof Uint8Array) || !value.byteLength)
          throw providerError("invalid-response", "OpenAI speech chunk is invalid");
        totalBytes += value.byteLength;
        if (totalBytes > MAX_AUDIO_BYTES)
          throw providerError("invalid-response", "OpenAI speech response exceeded limit");
        const even = alignPcm(value, carry);
        carry = even.carry;
        for (const part of splitFrames(even.data)) {
          if (pending) {
            const frame = audioFrame(input, pending, sequence++, timestampMs, false, text.length, totalBytes);
            timestampMs += frame.durationMs;
            yield frame;
          }
          pending = part;
        }
      }
      if (carry !== null)
        throw providerError("invalid-response", "OpenAI PCM response ended mid-sample");
      if (!pending)
        throw providerError("invalid-response", "OpenAI speech response contained no audio");
      yield audioFrame(input, pending, sequence, timestampMs, true, text.length, totalBytes);
    } catch (error) {
      if (signal.aborted)
        throw cancelledProviderError(OPENAI_STREAMING_TTS_PROVIDER_ID, "tts");
      if (error instanceof VoiceProviderError) throw error;
      throw providerError("network", "OpenAI speech stream disconnected", true, error);
    } finally {
      try { await reader.cancel(); } catch { /* best effort */ }
    }
  }
}

function validateSpeakableSegment(value: string): string {
  const text = value.trim();
  if (!text || text.length > MAX_TEXT_CHARACTERS || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))
    throw providerError("configuration", "Speakable segment is invalid");
  return text;
}

function validateVoice(value: string): string {
  return OPENAI_TTS_VOICES.some((voice) => voice.id === value)
    ? value
    : OPENAI_TTS_DEFAULT_VOICE;
}

function speechEndpoint(endpoint?: string): string {
  if (!endpoint) return DEFAULT_ENDPOINT;
  return new URL("/v1/audio/speech", endpoint).toString();
}

function prosodyInstructions(style?: string, speed = 1): string {
  const safeStyle = style && /^[a-z-]{1,24}$/i.test(style) ? style : "natural";
  const pace = speed < 0.95 ? "slightly slower" : speed > 1.15 ? "slightly faster" : "natural pace";
  return `Speak in a ${safeStyle} tone at a ${pace}.`;
}

function alignPcm(value: Uint8Array, carry: number | null): { data: Uint8Array; carry: number | null } {
  let data = value;
  if (carry !== null) {
    const joined = new Uint8Array(value.byteLength + 1);
    joined[0] = carry;
    joined.set(value, 1);
    data = joined;
  }
  if (data.byteLength % 2 === 0) return { data, carry: null };
  return { data: data.slice(0, -1), carry: data[data.byteLength - 1] };
}

function* splitFrames(data: Uint8Array): Iterable<Uint8Array> {
  for (let offset = 0; offset < data.byteLength; offset += MAX_FRAME_BYTES)
    yield data.slice(offset, Math.min(data.byteLength, offset + MAX_FRAME_BYTES));
}

function audioFrame(
  input: SpeechPlan,
  data: Uint8Array,
  sequence: number,
  timestampMs: number,
  final: boolean,
  characters: number,
  bytesReceived: number,
): AudioFrame {
  const durationMs = (data.byteLength / (PCM_SAMPLE_RATE * PCM_CHANNELS * 2)) * 1_000;
  return {
    type: "audio",
    context: input.context,
    segmentId: input.segmentId,
    sequence,
    timestampMs,
    durationMs,
    sampleRate: PCM_SAMPLE_RATE,
    channels: PCM_CHANNELS,
    encoding: "pcm_s16le",
    data,
    final,
    usage: final ? { audioOutputMs: timestampMs + durationMs, characters, bytesReceived } : undefined,
  };
}

function providerError(
  category: VoiceProviderErrorCategory,
  message: string,
  retryable = false,
  cause?: unknown,
): VoiceProviderError {
  return new VoiceProviderError({
    providerId: OPENAI_STREAMING_TTS_PROVIDER_ID,
    kind: "tts",
    category,
    message,
    retryable,
    cause,
  });
}
