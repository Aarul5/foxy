import WebSocket, { type ClientOptions, type RawData } from "ws";
import { guardProviderStream } from "../../stream-guard";
import {
  cancelledProviderError,
  VoiceProviderError,
  type VoiceProviderErrorCategory,
} from "../../errors";
import type {
  SttEvent,
  SttInput,
  StreamingStt,
  VoiceProviderCapabilities,
  VoiceProviderHealth,
  VoiceProviderTelemetry,
} from "../../types";
import { TranscriptStabilityNormalizer } from "../transcript-stability";

export const OPENAI_REALTIME_STT_PROVIDER_ID = "openai-realtime-stt";
export const OPENAI_REALTIME_STT_MODEL = "gpt-realtime-whisper";
const DEFAULT_ENDPOINT = "wss://api.openai.com/v1/realtime?intent=transcription";
const MAX_SERVER_MESSAGE_BYTES = 65_536;
const MAX_BUFFERED_SEND_BYTES = 524_288;
const MAX_INPUT_FRAMES = 3000;

export interface OpenAiRealtimeProfile {
  profileId: string;
  apiKey: string;
  validationStatus: "untested" | "valid" | "invalid";
  endpoint?: string;
}

export interface OpenAiRealtimeSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: RawData) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: (code: number) => void): this;
  send(data: string, callback?: (error?: Error) => void): void;
  close(code?: number): void;
}

export interface OpenAiRealtimeSttOptions {
  resolveProfile: () => OpenAiRealtimeProfile | null;
  hasMicrophoneConsent: () => boolean;
  socketFactory?: (
    url: string,
    options: ClientOptions,
  ) => OpenAiRealtimeSocket;
  now?: () => number;
  onTelemetry?: (event: VoiceProviderTelemetry) => void;
}

class MessageQueue {
  private values: unknown[] = [];
  private waiters: Array<{
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }> = [];
  private failure: Error | null = null;

  push(value: unknown): void {
    if (this.failure) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(value);
    else this.values.push(value);
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  next(timeoutMs = 20_000): Promise<unknown> {
    if (this.values.length) return Promise.resolve(this.values.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.resolve === wrappedResolve);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(providerError("timeout", "OpenAI transcription timed out", true));
      }, timeoutMs);
      const wrappedResolve = (value: unknown) => {
        clearTimeout(timer);
        resolve(value);
      };
      const wrappedReject = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      this.waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }
}

export class OpenAiRealtimeSttAdapter implements StreamingStt {
  readonly capabilities: VoiceProviderCapabilities & { kind: "stt" } = {
    id: OPENAI_REALTIME_STT_PROVIDER_ID,
    kind: "stt",
    locality: "cloud",
    streaming: true,
    cancellable: true,
    languages: ["en", "en-US", "multilingual"],
    sampleRates: [16_000],
    encodings: ["pcm_f32le"],
    partialTranscripts: true,
    wordTimestamps: false,
    supportsResume: false,
  };

  constructor(private readonly options: OpenAiRealtimeSttOptions) {}

  async checkHealth(
    _context: SttInput["context"],
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth> {
    if (signal.aborted)
      throw cancelledProviderError(OPENAI_REALTIME_STT_PROVIDER_ID, "stt");
    const profile = this.options.resolveProfile();
    return {
      providerId: OPENAI_REALTIME_STT_PROVIDER_ID,
      kind: "stt",
      state: !profile
        ? "authentication-required"
        : profile.validationStatus === "valid"
          ? "healthy"
          : profile.validationStatus === "invalid"
            ? "authentication-required"
            : "degraded",
      checkedAtMs: (this.options.now ?? Date.now)(),
      reason: !profile
        ? "OpenAI credential profile is not configured"
        : profile.validationStatus === "untested"
          ? "OpenAI credential profile has not been validated"
          : profile.validationStatus === "invalid"
            ? "OpenAI credential profile is invalid"
            : undefined,
    };
  }

  start(input: SttInput, signal: AbortSignal): AsyncIterable<SttEvent> {
    return guardProviderStream({
      capabilities: this.capabilities,
      context: input.context,
      signal,
      source: this.stream(input, signal),
      operation: "stt",
      isFinal: (event) => event.type === "final" || event.type === "error",
      getErrorCategory: (event) =>
        event.type === "error" ? event.error.category : undefined,
      now: this.options.now,
      onTelemetry: this.options.onTelemetry,
    });
  }

  private async *stream(
    input: SttInput,
    signal: AbortSignal,
  ): AsyncIterable<SttEvent> {
    if (!this.options.hasMicrophoneConsent()) {
      throw providerError(
        "configuration",
        "Cloud microphone-audio consent is required",
      );
    }
    const profile = this.options.resolveProfile();
    if (!profile)
      throw providerError("authentication", "OpenAI credential profile is required");
    if (profile.validationStatus !== "valid")
      throw providerError("authentication", "OpenAI credential profile must be validated");
    if (signal.aborted)
      throw cancelledProviderError(OPENAI_REALTIME_STT_PROVIDER_ID, "stt");

    const messages = new MessageQueue();
    const socketFactory =
      this.options.socketFactory ??
      ((url, options) => new WebSocket(url, options) as OpenAiRealtimeSocket);
    const socket = socketFactory(realtimeEndpoint(profile.endpoint), {
      headers: { Authorization: `Bearer ${profile.apiKey}` },
      handshakeTimeout: 8_000,
      maxPayload: MAX_SERVER_MESSAGE_BYTES,
    });
    let intentionalClose = false;
    let totalAudioMs = 0;
    let bytesSent = 0;
    let frameCount = 0;
    const onAbort = () => {
      intentionalClose = true;
      safeClose(socket);
      messages.fail(cancelledProviderError(OPENAI_REALTIME_STT_PROVIDER_ID, "stt"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.on("message", (data) => {
      try {
        const buffer = rawDataBuffer(data);
        if (buffer.byteLength > MAX_SERVER_MESSAGE_BYTES)
          throw providerError("protocol", "OpenAI message exceeded limit");
        messages.push(JSON.parse(buffer.toString("utf8")));
      } catch (error) {
        messages.fail(
          error instanceof VoiceProviderError
            ? error
            : providerError("protocol", "OpenAI returned malformed JSON"),
        );
      }
    });
    socket.on("error", (error) => {
      messages.fail(providerError("network", "OpenAI connection failed", true, error));
    });
    socket.on("close", (code) => {
      if (!intentionalClose)
        messages.fail(
          providerError(
            code === 1008 ? "authentication" : "network",
            "OpenAI transcription connection closed",
            code !== 1008,
          ),
        );
    });

    try {
      await waitForOpen(socket, signal);
      await sendJson(socket, {
        type: "session.update",
        session: {
          type: "transcription",
          audio: {
            input: {
              format: { type: "audio/pcm", rate: 24_000 },
              transcription: {
                model: OPENAI_REALTIME_STT_MODEL,
                language: languageHint(input.language),
                delay: "low",
              },
              turn_detection: null,
            },
          },
        },
      }, signal);

      const sender = (async () => {
        let previousSequence = -1;
        for await (const frame of input.frames) {
          if (signal.aborted)
            throw cancelledProviderError(OPENAI_REALTIME_STT_PROVIDER_ID, "stt");
          if (
            frame.sequence <= previousSequence ||
            frame.sampleRate !== 16_000 ||
            frame.channels !== 1 ||
            frame.encoding !== "pcm_f32le" ||
            frame.data.byteLength !== 1_280 ||
            ++frameCount > MAX_INPUT_FRAMES
          ) {
            throw providerError("protocol", "Cloud STT input frame is invalid");
          }
          previousSequence = frame.sequence;
          const pcm16 = resampleF32To24KhzPcm16(frame.data);
          totalAudioMs += frame.durationMs;
          bytesSent += pcm16.byteLength;
          await sendJson(
            socket,
            {
              type: "input_audio_buffer.append",
              audio: pcm16.toString("base64"),
            },
            signal,
          );
        }
        await sendJson(socket, { type: "input_audio_buffer.commit" }, signal);
      })();
      void sender.catch((error) =>
        messages.fail(
          error instanceof Error ? error : providerError("provider", "OpenAI send failed"),
        ),
      );

      const normalizer = new TranscriptStabilityNormalizer();
      let accumulated = "";
      let sequence = 0;
      while (true) {
        const event = validateServerEvent(await messages.next());
        if (event.type === "ignored") continue;
        if (event.type === "delta") {
          accumulated += event.delta;
          for (const normalized of normalizer.accept("partial", accumulated)) {
            yield {
              type: normalized.type,
              context: input.context,
              sequence: sequence++,
              transcript: normalized.transcript,
              stability: normalized.stability,
              language: input.language,
              revisesStablePrefix: normalized.revisesStablePrefix,
            };
          }
          continue;
        }
        if (event.type === "completed") {
          await sender;
          for (const normalized of normalizer.accept("final", event.transcript)) {
            yield {
              type: normalized.type,
              context: input.context,
              sequence: sequence++,
              transcript: normalized.transcript,
              stability: normalized.stability,
              language: input.language,
              revisesStablePrefix: normalized.revisesStablePrefix,
              usage:
                normalized.type === "final"
                  ? {
                      audioInputMs: totalAudioMs,
                      bytesSent,
                      bytesReceived: event.bytesReceived,
                    }
                  : undefined,
            };
          }
          intentionalClose = true;
          safeClose(socket);
          return;
        }
        throw providerError(event.category, "OpenAI transcription failed", event.retryable);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      intentionalClose = true;
      safeClose(socket);
    }
  }
}

type NormalizedServerEvent =
  | { type: "ignored" }
  | { type: "delta"; delta: string }
  | { type: "completed"; transcript: string; bytesReceived?: number }
  | { type: "failed"; category: VoiceProviderErrorCategory; retryable: boolean };

function validateServerEvent(value: unknown): NormalizedServerEvent {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw providerError("protocol", "OpenAI event is invalid");
  const event = value as Record<string, unknown>;
  if (event.type === "conversation.item.input_audio_transcription.delta") {
    if (typeof event.delta !== "string" || event.delta.length > 8_000)
      throw providerError("invalid-response", "OpenAI transcript delta is invalid");
    return { type: "delta", delta: event.delta };
  }
  if (event.type === "conversation.item.input_audio_transcription.completed") {
    if (typeof event.transcript !== "string" || event.transcript.length > 16_000)
      throw providerError("invalid-response", "OpenAI final transcript is invalid");
    return {
      type: "completed",
      transcript: event.transcript,
      bytesReceived: Buffer.byteLength(JSON.stringify(event), "utf8"),
    };
  }
  if (event.type === "conversation.item.input_audio_transcription.failed" || event.type === "error") {
    const detail =
      event.error && typeof event.error === "object"
        ? (event.error as Record<string, unknown>)
        : {};
    const code = typeof detail.code === "string" ? detail.code.toLowerCase() : "";
    const category: VoiceProviderErrorCategory = code.includes("rate")
      ? "rate-limit"
      : code.includes("quota")
        ? "quota"
        : code.includes("auth") || code.includes("key")
          ? "authentication"
          : "provider";
    return {
      type: "failed",
      category,
      retryable: category !== "authentication" && category !== "quota",
    };
  }
  // Session/limit/status events are intentionally ignored by the caller.
  return { type: "ignored" };
}

function realtimeEndpoint(endpoint?: string): string {
  if (!endpoint) return DEFAULT_ENDPOINT;
  const parsed = new URL(endpoint);
  parsed.protocol = "wss:";
  parsed.pathname = "/v1/realtime";
  parsed.search = "?intent=transcription";
  parsed.hash = "";
  return parsed.toString();
}

function safeClose(socket: OpenAiRealtimeSocket): void {
  try {
    socket.close(1000);
  } catch {
    // A cancellation may race the WebSocket CONNECTING state. The aborted
    // stream is already failed locally; no credential or content is retained.
  }
}

async function waitForOpen(
  socket: OpenAiRealtimeSocket,
  signal: AbortSignal,
): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(providerError("timeout", "OpenAI connection timed out", true));
    }, 8_000);
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(cancelledProviderError(OPENAI_REALTIME_STT_PROVIDER_ID, "stt"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    socket.on("open", onOpen);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function sendJson(
  socket: OpenAiRealtimeSocket,
  value: Record<string, unknown>,
  signal: AbortSignal,
): Promise<void> {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, "utf8") > 4_096)
    throw providerError("protocol", "OpenAI client event exceeded limit");
  while (socket.bufferedAmount > MAX_BUFFERED_SEND_BYTES) {
    if (signal.aborted)
      throw cancelledProviderError(OPENAI_REALTIME_STT_PROVIDER_ID, "stt");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise<void>((resolve, reject) =>
    socket.send(encoded, (error) =>
      error
        ? reject(providerError("network", "OpenAI send failed", true, error))
        : resolve(),
    ),
  );
}

function resampleF32To24KhzPcm16(data: Uint8Array): Buffer {
  const input = new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4);
  const output = Buffer.alloc(480 * 2);
  for (let index = 0; index < 480; index++) {
    const source = index / 1.5;
    const low = Math.floor(source);
    const high = Math.min(input.length - 1, low + 1);
    const sample = input[low] + (input[high] - input[low]) * (source - low);
    const clamped = Math.max(-1, Math.min(1, sample));
    output.writeInt16LE(
      Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff),
      index * 2,
    );
  }
  return output;
}

function languageHint(language?: string): string | undefined {
  if (!language) return undefined;
  return language.split("-")[0]?.toLowerCase().slice(0, 8);
}

function rawDataBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

function providerError(
  category: VoiceProviderErrorCategory,
  message: string,
  retryable = false,
  cause?: unknown,
): VoiceProviderError {
  return new VoiceProviderError({
    providerId: OPENAI_REALTIME_STT_PROVIDER_ID,
    kind: "stt",
    category,
    message,
    retryable,
    cause,
  });
}

export async function validateOpenAiRealtimeCredential(
  profile: { endpoint?: string },
  credential: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; reason?: "authentication" | "network" | "provider" }> {
  try {
    const endpoint = profile.endpoint
      ? new URL("/v1/models/gpt-realtime-whisper", profile.endpoint).toString()
      : "https://api.openai.com/v1/models/gpt-realtime-whisper";
    const response = await fetchImpl(
      endpoint,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${credential}` },
        signal,
      },
    );
    if (response.ok) return { ok: true };
    if (response.status === 401 || response.status === 403)
      return { ok: false, reason: "authentication" };
    return { ok: false, reason: "provider" };
  } catch {
    return { ok: false, reason: signal.aborted ? "provider" : "network" };
  }
}
