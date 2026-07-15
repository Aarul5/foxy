import {
  cancelledProviderError,
  VoiceProviderError,
} from "../errors";
import { guardProviderStream } from "../stream-guard";
import type {
  AudioFrame,
  SpeechPlan,
  StreamingTts,
  VoiceProviderCapabilities,
  VoiceProviderHealth,
  VoiceProviderTelemetry,
} from "../types";
import type { LocalProviderRuntimeState } from "../stt/local-whisper-batch";

export const LOCAL_KOKORO_PROVIDER_ID = "local-kokoro";

export interface KokoroSpeechStream {
  push(text: string): void;
  close(): void;
  abort(): void;
}

export interface KokoroBackend {
  synthesizeLocal(
    text: string,
    voice: string,
    speed: number,
  ): Promise<{ audio: Buffer; mime: string }>;
  createSpeechStream(
    voice: string,
    speed: number,
    onWav: (wav: Buffer) => void,
    onDone: () => void,
    onError: (error: unknown) => void,
  ): KokoroSpeechStream;
  warmup?: () => void | Promise<void>;
}

export interface LocalKokoroOptions {
  defaultVoice?: string;
  voices?: Array<{ id: string; locale: string; styles?: string[] }>;
  now?: () => number;
  onTelemetry?: (event: VoiceProviderTelemetry) => void;
}

type StreamEvent =
  | { type: "wav"; wav: Buffer }
  | { type: "done" }
  | { type: "error"; error: unknown };

function wavMetadata(wav: Buffer): {
  sampleRate: number;
  channels: number;
  durationMs: number;
} {
  if (
    wav.length < 44 ||
    wav.toString("ascii", 0, 4) !== "RIFF" ||
    wav.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new VoiceProviderError({
      providerId: LOCAL_KOKORO_PROVIDER_ID,
      kind: "tts",
      category: "invalid-response",
      message: "Kokoro returned invalid WAV audio",
    });
  }
  const channels = wav.readUInt16LE(22);
  const sampleRate = wav.readUInt32LE(24);
  const byteRate = wav.readUInt32LE(28);
  const dataBytes = wav.readUInt32LE(40);
  if (!channels || !sampleRate || !byteRate || 44 + dataBytes > wav.length) {
    throw new VoiceProviderError({
      providerId: LOCAL_KOKORO_PROVIDER_ID,
      kind: "tts",
      category: "invalid-response",
      message: "Kokoro WAV metadata is invalid",
    });
  }
  return {
    sampleRate,
    channels,
    durationMs: Math.round((dataBytes / byteRate) * 1000),
  };
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted)
    throw cancelledProviderError(LOCAL_KOKORO_PROVIDER_ID, "tts");
}

export class LocalKokoroAdapter implements StreamingTts {
  readonly capabilities: VoiceProviderCapabilities & { kind: "tts" };
  private runtimeState: LocalProviderRuntimeState = "installed";
  private warmPromise: Promise<void> | null = null;

  constructor(
    private readonly backend: KokoroBackend,
    private readonly options: LocalKokoroOptions = {},
  ) {
    const defaultVoice = options.defaultVoice ?? "af_bella";
    this.capabilities = {
      id: LOCAL_KOKORO_PROVIDER_ID,
      kind: "tts",
      locality: "local",
      streaming: true,
      cancellable: true,
      languages: ["en", "en-US"],
      sampleRates: [24_000],
      encodings: ["wav"],
      voices: options.voices ?? [{ id: defaultVoice, locale: "en-US" }],
      supportsResume: false,
    };
  }

  getRuntimeState(): LocalProviderRuntimeState {
    return this.runtimeState;
  }

  async warmup(): Promise<void> {
    if (this.runtimeState === "warm") return;
    if (this.warmPromise) return this.warmPromise;
    this.runtimeState = "loading";
    this.warmPromise = Promise.resolve()
      .then(() => this.backend.warmup?.())
      .then(
        () => {
          this.runtimeState = "warm";
        },
        (error) => {
          this.runtimeState = "failed";
          throw new VoiceProviderError({
            providerId: LOCAL_KOKORO_PROVIDER_ID,
            kind: "tts",
            category: "local-model",
            message: "Local Kokoro warm-up failed",
            retryable: true,
            cause: error,
          });
        },
      )
      .finally(() => {
        this.warmPromise = null;
      });
    return this.warmPromise;
  }

  async restart(): Promise<void> {
    this.runtimeState = "installed";
    await this.warmup();
  }

  dispose(): void {
    this.runtimeState = "installed";
    this.warmPromise = null;
  }

  async checkHealth(
    _context: SpeechPlan["context"],
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth> {
    throwIfAborted(signal);
    return {
      providerId: LOCAL_KOKORO_PROVIDER_ID,
      kind: "tts",
      state:
        this.runtimeState === "failed"
          ? "unavailable"
          : this.runtimeState === "loading"
            ? "warming"
            : this.runtimeState === "warm"
              ? "healthy"
              : "degraded",
      checkedAtMs: (this.options.now ?? Date.now)(),
      reason:
        this.runtimeState === "installed"
          ? "model installed but not loaded"
          : this.runtimeState === "failed"
            ? "local model failed"
            : undefined,
    };
  }

  synthesize(input: SpeechPlan, signal: AbortSignal): AsyncIterable<AudioFrame> {
    return guardProviderStream({
      capabilities: this.capabilities,
      context: input.context,
      signal,
      source: this.streamWav(input, signal),
      operation: "tts",
      isFinal: (frame) => frame.final,
      now: this.options.now,
      onTelemetry: this.options.onTelemetry,
    });
  }

  createTextStream(
    voice: string,
    speed: number,
    onWav: (wav: Buffer) => void,
    onDone: () => void,
    onError: (error: unknown) => void,
  ): KokoroSpeechStream {
    return this.backend.createSpeechStream(
      voice,
      speed,
      onWav,
      onDone,
      onError,
    );
  }

  async synthesizeBatch(
    input: SpeechPlan,
    signal: AbortSignal,
  ): Promise<{ audio: Buffer; mime: string }> {
    throwIfAborted(signal);
    const operation = this.backend.synthesizeLocal(
      input.text,
      input.voiceId,
      input.speed ?? 1.1,
    );
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(cancelledProviderError(LOCAL_KOKORO_PROVIDER_ID, "tts"));
      };
      const cleanup = () => signal.removeEventListener("abort", onAbort);
      signal.addEventListener("abort", onAbort, { once: true });
      operation.then(
        (result) => {
          cleanup();
          this.runtimeState = "warm";
          resolve(result);
        },
        (error) => {
          cleanup();
          this.runtimeState = "failed";
          reject(
            error instanceof VoiceProviderError
              ? error
              : new VoiceProviderError({
                  providerId: LOCAL_KOKORO_PROVIDER_ID,
                  kind: "tts",
                  category: "local-model",
                  message: "Local Kokoro synthesis failed",
                  retryable: true,
                  cause: error,
                }),
          );
        },
      );
    });
  }

  private async *streamWav(
    input: SpeechPlan,
    signal: AbortSignal,
  ): AsyncIterable<AudioFrame> {
    throwIfAborted(signal);
    const events: StreamEvent[] = [];
    let wake: (() => void) | null = null;
    let settled = false;
    const enqueue = (event: StreamEvent) => {
      if (settled) return;
      events.push(event);
      wake?.();
      wake = null;
    };
    const stream = this.createTextStream(
      input.voiceId,
      input.speed ?? 1.1,
      (wav) => enqueue({ type: "wav", wav }),
      () => enqueue({ type: "done" }),
      (error) => enqueue({ type: "error", error }),
    );
    let abortSent = false;
    const abortStream = () => {
      if (abortSent) return;
      abortSent = true;
      stream.abort();
    };
    const onAbort = () => {
      abortStream();
      enqueue({
        type: "error",
        error: cancelledProviderError(LOCAL_KOKORO_PROVIDER_ID, "tts"),
      });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    stream.push(input.text);
    stream.close();

    let pending: Buffer | null = null;
    let sequence = 0;
    let totalOutputMs = 0;
    let totalBytes = 0;
    try {
      while (true) {
        if (!events.length) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        const event = events.shift();
        if (!event) continue;
        if (event.type === "error") {
          if (event.error instanceof VoiceProviderError) throw event.error;
          this.runtimeState = "failed";
          throw new VoiceProviderError({
            providerId: LOCAL_KOKORO_PROVIDER_ID,
            kind: "tts",
            category: "local-model",
            message: "Local Kokoro stream failed",
            retryable: true,
            cause: event.error,
          });
        }
        if (event.type === "wav") {
          if (pending) {
            const frame = this.frame(input, pending, sequence++, false);
            totalOutputMs += frame.durationMs;
            totalBytes += frame.data.byteLength;
            yield frame;
          }
          pending = event.wav;
          continue;
        }
        if (!pending) {
          throw new VoiceProviderError({
            providerId: LOCAL_KOKORO_PROVIDER_ID,
            kind: "tts",
            category: "invalid-response",
            message: "Local Kokoro completed without audio",
          });
        }
        this.runtimeState = "warm";
        const finalFrame = this.frame(input, pending, sequence, true);
        totalOutputMs += finalFrame.durationMs;
        totalBytes += finalFrame.data.byteLength;
        finalFrame.usage = {
          audioOutputMs: totalOutputMs,
          characters: input.text.length,
          bytesReceived: totalBytes,
        };
        yield finalFrame;
        return;
      }
    } finally {
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) abortStream();
    }
  }

  private frame(
    input: SpeechPlan,
    wav: Buffer,
    sequence: number,
    final: boolean,
  ): AudioFrame {
    const metadata = wavMetadata(wav);
    return {
      type: "audio",
      context: input.context,
      segmentId: input.segmentId,
      sequence,
      timestampMs: (this.options.now ?? Date.now)(),
      durationMs: metadata.durationMs,
      sampleRate: metadata.sampleRate,
      channels: metadata.channels,
      encoding: "wav",
      data: new Uint8Array(wav),
      final,
      usage: undefined,
    };
  }
}
