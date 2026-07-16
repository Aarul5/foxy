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

export const GEMINI_STREAMING_TTS_PROVIDER_ID = "gemini-streaming-tts";
export const GOOGLE_GEMINI_CREDENTIAL_PROVIDER_ID = "google-gemini";
export const GEMINI_STREAMING_TTS_MODEL = "gemini-3.1-flash-tts-preview";
export const GEMINI_TTS_DEFAULT_VOICE = "Kore";
const DEFAULT_ENDPOINT = "https://generativelanguage.googleapis.com";
const MAX_TEXT_CHARACTERS = 4_096;
const MAX_AUDIO_BYTES = 16_777_216;
const MAX_SSE_BYTES = 24_000_000;
const PCM_SAMPLE_RATE = 24_000;
const PCM_CHANNELS = 1;
const MAX_FRAME_BYTES = 48_000;

const GEMINI_VOICE_OPTIONS = [
  ["Zephyr", "Bright"], ["Puck", "Upbeat"], ["Charon", "Informative"],
  ["Kore", "Firm"], ["Fenrir", "Excitable"], ["Leda", "Youthful"],
  ["Orus", "Firm"], ["Aoede", "Breezy"], ["Callirrhoe", "Easy-going"],
  ["Autonoe", "Bright"], ["Enceladus", "Breathy"], ["Iapetus", "Clear"],
  ["Umbriel", "Easy-going"], ["Algieba", "Smooth"], ["Despina", "Smooth"],
  ["Erinome", "Clear"], ["Algenib", "Gravelly"], ["Rasalgethi", "Informative"],
  ["Laomedeia", "Upbeat"], ["Achernar", "Soft"], ["Alnilam", "Firm"],
  ["Schedar", "Even"], ["Gacrux", "Mature"], ["Pulcherrima", "Forward"],
  ["Achird", "Friendly"], ["Zubenelgenubi", "Casual"],
  ["Vindemiatrix", "Gentle"], ["Sadachbia", "Lively"],
  ["Sadaltager", "Knowledgeable"], ["Sulafat", "Warm"],
] as const;

export const GEMINI_TTS_VOICES: VoiceProviderVoice[] = GEMINI_VOICE_OPTIONS.map(
  ([id, trait]) => ({ id, locale: "multilingual", styles: [trait] }),
);

export interface GeminiTtsProfile {
  profileId: string;
  apiKey: string;
  validationStatus: "untested" | "valid" | "invalid";
  endpoint?: string;
  configurationRevision?: number;
}

export interface GeminiStreamingTtsOptions {
  resolveProfile: () => GeminiTtsProfile | null;
  hasAssistantTextConsent: () => boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onTelemetry?: (event: VoiceProviderTelemetry) => void;
}

export class GeminiStreamingTtsAdapter implements StreamingTts {
  readonly capabilities: VoiceProviderCapabilities & { kind: "tts" } = {
    id: GEMINI_STREAMING_TTS_PROVIDER_ID,
    kind: "tts",
    locality: "cloud",
    streaming: true,
    cancellable: true,
    languages: ["en", "en-US", "multilingual"],
    sampleRates: [PCM_SAMPLE_RATE],
    encodings: ["pcm_s16le"],
    voices: GEMINI_TTS_VOICES.map((voice) => ({ ...voice })),
    supportsResume: false,
  };

  constructor(private readonly options: GeminiStreamingTtsOptions) {}

  async checkHealth(
    _context: SpeechPlan["context"],
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth> {
    if (signal.aborted)
      throw cancelledProviderError(GEMINI_STREAMING_TTS_PROVIDER_ID, "tts");
    const profile = this.options.resolveProfile();
    return {
      providerId: GEMINI_STREAMING_TTS_PROVIDER_ID,
      kind: "tts",
      state: !profile || profile.validationStatus === "invalid"
        ? "authentication-required"
        : profile.validationStatus === "valid"
          ? "healthy"
          : "degraded",
      checkedAtMs: (this.options.now ?? Date.now)(),
      reason: !profile
        ? "Google Gemini credential profile is not configured"
        : profile.validationStatus === "invalid"
          ? "Google Gemini credential profile is invalid"
          : profile.validationStatus === "untested"
            ? "Google Gemini credential profile has not been validated"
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
      throw providerError("authentication", "Google Gemini credential profile is required");
    if (profile.validationStatus !== "valid")
      throw providerError(
        "authentication",
        "Google Gemini credential profile must be validated",
      );
    const text = validateSpeakableSegment(input.text);
    const voice = validateVoice(input.voiceId);
    if (signal.aborted)
      throw cancelledProviderError(GEMINI_STREAMING_TTS_PROVIDER_ID, "tts");

    const requestUrl = speechEndpoint(profile.endpoint);
    const requestInit: RequestInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "x-goog-api-key": profile.apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [{ text: speechPrompt(text, input.style, input.speed) }],
          },
        ],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: voice },
            },
          },
        },
      }),
      signal,
    };
    let response: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        response = await (this.options.fetchImpl ?? fetch)(requestUrl, requestInit);
      } catch (error) {
        if (signal.aborted)
          throw cancelledProviderError(GEMINI_STREAMING_TTS_PROVIDER_ID, "tts");
        throw providerError("network", "Google Gemini speech request failed", true, error);
      }
      if (response.ok || response.status < 500 || attempt > 0) break;
      try { await response.body?.cancel(); } catch { /* best effort */ }
      await waitForServerRetry(signal);
    }
    if (!response)
      throw providerError("network", "Google Gemini speech request failed", true);
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* best effort */ }
      const category = httpErrorCategory(response.status);
      throw providerError(
        category,
        "Google Gemini speech synthesis failed",
        category === "rate-limit" || category === "server",
      );
    }
    if (!response.body)
      throw providerError("invalid-response", "Google Gemini speech response had no body");

    const reader = response.body.getReader();
    let pending: Uint8Array | null = null;
    let carry: number | null = null;
    let sequence = 0;
    let totalAudioBytes = 0;
    let timestampMs = 0;
    try {
      for await (const eventData of readSseData(reader, signal)) {
        if (eventData === "[DONE]") continue;
        const chunks = extractAudioChunks(eventData);
        for (const chunk of chunks) {
          totalAudioBytes += chunk.byteLength;
          if (totalAudioBytes > MAX_AUDIO_BYTES) {
            throw providerError(
              "invalid-response",
              "Google Gemini speech response exceeded limit",
            );
          }
          const even = alignPcm(chunk, carry);
          carry = even.carry;
          for (const part of splitFrames(even.data)) {
            if (pending) {
              const frame = audioFrame(
                input,
                pending,
                sequence++,
                timestampMs,
                false,
                text.length,
                totalAudioBytes,
              );
              timestampMs += frame.durationMs;
              yield frame;
            }
            pending = part;
          }
        }
      }
      if (carry !== null)
        throw providerError("invalid-response", "Google Gemini PCM ended mid-sample");
      if (!pending)
        throw providerError(
          "invalid-response",
          "Google Gemini speech response contained no audio",
        );
      yield audioFrame(
        input,
        pending,
        sequence,
        timestampMs,
        true,
        text.length,
        totalAudioBytes,
      );
    } catch (error) {
      if (signal.aborted)
        throw cancelledProviderError(GEMINI_STREAMING_TTS_PROVIDER_ID, "tts");
      if (error instanceof VoiceProviderError) throw error;
      throw providerError("network", "Google Gemini speech stream disconnected", true, error);
    } finally {
      try { await reader.cancel(); } catch { /* best effort */ }
    }
  }
}

async function* readSseData(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): AsyncIterable<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let receivedBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (signal.aborted)
      throw cancelledProviderError(GEMINI_STREAMING_TTS_PROVIDER_ID, "tts");
    if (done) break;
    if (!(value instanceof Uint8Array) || !value.byteLength)
      throw providerError("invalid-response", "Google Gemini SSE chunk is invalid");
    receivedBytes += value.byteLength;
    if (receivedBytes > MAX_SSE_BYTES)
      throw providerError("invalid-response", "Google Gemini SSE response exceeded limit");
    buffer += decoder.decode(value, { stream: true });
    while (true) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match || match.index === undefined) break;
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const data = sseBlockData(block);
      if (data !== null) yield data;
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    const data = sseBlockData(buffer);
    if (data !== null) yield data;
  }
}

function sseBlockData(block: string): string | null {
  const lines = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""));
  return lines.length ? lines.join("\n") : null;
}

function extractAudioChunks(eventData: string): Uint8Array[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(eventData);
  } catch (error) {
    throw providerError("protocol", "Google Gemini returned malformed SSE JSON", false, error);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw providerError("protocol", "Google Gemini response event is invalid");
  const event = parsed as Record<string, unknown>;
  if (event.error && typeof event.error === "object") {
    const error = event.error as Record<string, unknown>;
    const status = typeof error.status === "string" ? error.status.toLowerCase() : "";
    const code = typeof error.code === "number" ? error.code : 0;
    const category: VoiceProviderErrorCategory =
      code === 401 || code === 403 || status.includes("permission") || status.includes("auth")
        ? "authentication"
        : code === 429 || status.includes("resource_exhausted")
          ? "rate-limit"
          : code >= 500
            ? "server"
            : "provider";
    throw providerError(category, "Google Gemini speech stream returned an error", category === "rate-limit" || category === "server");
  }
  const candidates = Array.isArray(event.candidates) ? event.candidates : [];
  const chunks: Uint8Array[] = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const content = (candidate as Record<string, unknown>).content;
    if (!content || typeof content !== "object") continue;
    const parts = (content as Record<string, unknown>).parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const inlineData = (part as Record<string, unknown>).inlineData;
      if (inlineData === undefined) continue;
      if (!inlineData || typeof inlineData !== "object")
        throw providerError("invalid-response", "Google Gemini audio part is invalid");
      const record = inlineData as Record<string, unknown>;
      if (typeof record.data !== "string")
        throw providerError("invalid-response", "Google Gemini audio data is invalid");
      validatePcmMime(record.mimeType);
      chunks.push(decodeBase64(record.data));
    }
  }
  return chunks;
}

function validatePcmMime(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "string" || !value.toLowerCase().startsWith("audio/"))
    throw providerError(
      "unsupported-capability",
      "Google Gemini returned unsupported audio",
    );
  const rate = /(?:^|;)\s*rate=(\d+)/i.exec(value)?.[1];
  if (rate && Number(rate) !== PCM_SAMPLE_RATE)
    throw providerError(
      "unsupported-capability",
      "Google Gemini returned an unsupported sample rate",
    );
}

function decodeBase64(value: string): Uint8Array {
  if (
    !value ||
    value.length > Math.ceil(MAX_AUDIO_BYTES * 4 / 3) + 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value) ||
    value.length % 4 === 1
  ) {
    throw providerError("invalid-response", "Google Gemini audio encoding is invalid");
  }
  const padded = value + "=".repeat((4 - value.length % 4) % 4);
  const decoded = Buffer.from(padded, "base64");
  if (!decoded.byteLength)
    throw providerError("invalid-response", "Google Gemini audio encoding is empty");
  return new Uint8Array(decoded);
}

function validateSpeakableSegment(value: string): string {
  const text = value.trim();
  if (
    !text ||
    text.length > MAX_TEXT_CHARACTERS ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)
  ) {
    throw providerError("configuration", "Speakable segment is invalid");
  }
  return text;
}

function validateVoice(value: string): string {
  return GEMINI_TTS_VOICES.some((voice) => voice.id === value)
    ? value
    : GEMINI_TTS_DEFAULT_VOICE;
}

function speechEndpoint(endpoint?: string): string {
  const url = new URL(
    `/v1beta/models/${GEMINI_STREAMING_TTS_MODEL}:streamGenerateContent`,
    endpoint ?? DEFAULT_ENDPOINT,
  );
  url.searchParams.set("alt", "sse");
  return url.toString();
}

function validationEndpoint(endpoint?: string): string {
  return new URL(
    `/v1beta/models/${GEMINI_STREAMING_TTS_MODEL}`,
    endpoint ?? DEFAULT_ENDPOINT,
  ).toString();
}

function speechPrompt(text: string, style?: string, speed = 1): string {
  const safeStyle = style && /^[a-z-]{1,24}$/i.test(style) ? style : "natural";
  const pace = speed < 0.95
    ? "slightly slower than normal"
    : speed > 1.15
      ? "slightly faster than normal"
      : "at a natural pace";
  return [
    "Synthesize a single-speaker voice performance. Recite exactly and only the text inside <transcript>.",
    "Do not read headings, directions, delimiters, or audio-tag names aloud. Interpret supported bracketed audio tags as silent performance cues.",
    "# AUDIO PROFILE: Foxy",
    "A warm, capable desktop companion: attentive, quick, emotionally intelligent, and never theatrical.",
    "## THE SCENE: A private real-time desktop conversation",
    "Foxy is responding directly to one person at conversational distance. The exchange should feel present and spontaneous, not narrated or announced.",
    "### DIRECTOR'S NOTES",
    `Style: ${toneDirection(safeStyle)}`,
    `Pacing: Speak ${pace}. Let commas and ellipses create brief natural pauses; do not rush short answers.`,
    "Articulation: Clear and effortless. Use a subtle vocal smile when appropriate, natural sentence-level pitch movement, and restrained emphasis on the most meaningful words.",
    "Dynamics: Follow inline audio tags only when they fit the transcript. Keep laughs, sighs, whispers, and other reactions subtle and human; never exaggerate them.",
    "### SAMPLE CONTEXT",
    "A trusted assistant gives a concise, grounded answer and leaves comfortable space for the person to respond.",
    "#### TRANSCRIPT",
    "<transcript>",
    escapeTranscript(text),
    "</transcript>",
  ].join("\n");
}

function toneDirection(style: string): string {
  const directions: Record<string, string> = {
    warm: "Warm and present, with a gentle vocal smile and sincere interest.",
    neutral: "Natural and conversational, clear and even without sounding flat.",
    excited: "Bright and energized with controlled enthusiasm, never shouting.",
    calm: "Unhurried, reassuring, and soft-edged, with comfortable breathing room.",
    serious: "Grounded and measured, direct without becoming cold or melodramatic.",
  };
  return directions[style] ?? "Natural, attentive, and conversational.";
}

async function waitForServerRetry(signal: AbortSignal): Promise<void> {
  if (signal.aborted)
    throw cancelledProviderError(GEMINI_STREAMING_TTS_PROVIDER_ID, "tts");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, 120);
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledProviderError(GEMINI_STREAMING_TTS_PROVIDER_ID, "tts"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function escapeTranscript(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function httpErrorCategory(status: number): VoiceProviderErrorCategory {
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) return "rate-limit";
  if (status === 402) return "quota";
  if (status >= 500) return "server";
  return "provider";
}

function alignPcm(
  value: Uint8Array,
  carry: number | null,
): { data: Uint8Array; carry: number | null } {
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
    usage: final
      ? { audioOutputMs: timestampMs + durationMs, characters, bytesReceived }
      : undefined,
  };
}

function providerError(
  category: VoiceProviderErrorCategory,
  message: string,
  retryable = false,
  cause?: unknown,
): VoiceProviderError {
  return new VoiceProviderError({
    providerId: GEMINI_STREAMING_TTS_PROVIDER_ID,
    kind: "tts",
    category,
    message,
    retryable,
    cause,
  });
}

export async function validateGeminiTtsCredential(
  profile: { endpoint?: string },
  credential: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; reason?: "authentication" | "network" | "provider" }> {
  try {
    const response = await fetchImpl(validationEndpoint(profile.endpoint), {
      method: "GET",
      headers: { "x-goog-api-key": credential },
      signal,
    });
    try { await response.body?.cancel(); } catch { /* best effort */ }
    if (response.ok) return { ok: true };
    if (response.status === 401 || response.status === 403)
      return { ok: false, reason: "authentication" };
    return { ok: false, reason: "provider" };
  } catch {
    return { ok: false, reason: signal.aborted ? "provider" : "network" };
  }
}
