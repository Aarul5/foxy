import {
  cancelledProviderError,
  VoiceProviderError,
} from "../errors";
import { guardProviderStream } from "../stream-guard";
import type {
  SttEvent,
  SttInput,
  StreamingStt,
  VoiceAudioInputFrame,
  VoiceProviderCapabilities,
  VoiceProviderHealth,
  VoiceProviderTelemetry,
} from "../types";

export const LOCAL_WHISPER_PROVIDER_ID = "local-whisper-batch";

export interface WhisperBatchBackend {
  transcribe(pcm: Float32Array): Promise<string>;
  warmup?(): void | Promise<void>;
  dispose?(): void;
}

export interface LocalWhisperBatchOptions {
  language?: string;
  now?: () => number;
  onTelemetry?: (event: VoiceProviderTelemetry) => void;
}

export type LocalProviderRuntimeState =
  | "installed"
  | "loading"
  | "warm"
  | "failed";

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted)
    throw cancelledProviderError(LOCAL_WHISPER_PROVIDER_ID, "stt");
}

function decodeFrame(frame: VoiceAudioInputFrame): Float32Array {
  if (frame.sampleRate !== 16_000 || frame.channels !== 1) {
    throw new VoiceProviderError({
      providerId: LOCAL_WHISPER_PROVIDER_ID,
      kind: "stt",
      category: "unsupported-capability",
      message: "Local Whisper requires 16 kHz mono PCM",
    });
  }
  const bytesPerSample = frame.encoding === "pcm_f32le" ? 4 : 2;
  if (frame.data.byteLength % bytesPerSample !== 0) {
    throw new VoiceProviderError({
      providerId: LOCAL_WHISPER_PROVIDER_ID,
      kind: "stt",
      category: "invalid-response",
      message: "PCM input frame is not sample-aligned",
    });
  }
  const view = new DataView(
    frame.data.buffer,
    frame.data.byteOffset,
    frame.data.byteLength,
  );
  const samples = new Float32Array(frame.data.byteLength / bytesPerSample);
  for (let index = 0; index < samples.length; index++) {
    samples[index] =
      frame.encoding === "pcm_f32le"
        ? view.getFloat32(index * 4, true)
        : view.getInt16(index * 2, true) / 0x8000;
  }
  return samples;
}

async function abortable<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(cancelledProviderError(LOCAL_WHISPER_PROVIDER_ID, "stt"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export class LocalWhisperBatchAdapter implements StreamingStt {
  readonly capabilities: VoiceProviderCapabilities & { kind: "stt" } = {
    id: LOCAL_WHISPER_PROVIDER_ID,
    kind: "stt",
    locality: "local",
    streaming: false,
    cancellable: true,
    languages: ["en", "en-US"],
    sampleRates: [16_000],
    encodings: ["pcm_f32le", "pcm_s16le"],
    partialTranscripts: false,
    wordTimestamps: false,
    supportsResume: false,
  };

  private runtimeState: LocalProviderRuntimeState = "installed";
  private warmPromise: Promise<void> | null = null;

  constructor(
    private readonly backend: WhisperBatchBackend,
    private readonly options: LocalWhisperBatchOptions = {},
  ) {}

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
            providerId: LOCAL_WHISPER_PROVIDER_ID,
            kind: "stt",
            category: "local-model",
            message: "Local Whisper warm-up failed",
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
    this.backend.dispose?.();
    this.runtimeState = "installed";
    await this.warmup();
  }

  dispose(): void {
    this.backend.dispose?.();
    this.runtimeState = "installed";
    this.warmPromise = null;
  }

  async checkHealth(
    _context: SttInput["context"],
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth> {
    throwIfAborted(signal);
    return {
      providerId: LOCAL_WHISPER_PROVIDER_ID,
      kind: "stt",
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

  start(input: SttInput, signal: AbortSignal): AsyncIterable<SttEvent> {
    return guardProviderStream({
      capabilities: this.capabilities,
      context: input.context,
      signal,
      source: this.transcribe(input, signal),
      operation: "stt",
      isFinal: (event) => event.type === "final" || event.type === "error",
      getErrorCategory: (event) =>
        event.type === "error" ? event.error.category : undefined,
      now: this.options.now,
      onTelemetry: this.options.onTelemetry,
    });
  }

  private async *transcribe(
    input: SttInput,
    signal: AbortSignal,
  ): AsyncIterable<SttEvent> {
    const chunks: Float32Array[] = [];
    let sampleCount = 0;
    let audioInputMs = 0;
    let lastSequence = -1;
    const iterator = input.frames[Symbol.asyncIterator]();
    try {
      while (true) {
        const item = await abortable(iterator.next(), signal);
        if (item.done) break;
        const frame = item.value;
        if (frame.sequence <= lastSequence) {
          throw new VoiceProviderError({
            providerId: LOCAL_WHISPER_PROVIDER_ID,
            kind: "stt",
            category: "protocol",
            message: "STT input frame sequence is not strictly increasing",
          });
        }
        lastSequence = frame.sequence;
        const decoded = decodeFrame(frame);
        chunks.push(decoded);
        sampleCount += decoded.length;
        audioInputMs += frame.durationMs;
      }
    } finally {
      await iterator.return?.();
    }
    throwIfAborted(signal);
    const pcm = new Float32Array(sampleCount);
    let offset = 0;
    for (const chunk of chunks) {
      pcm.set(chunk, offset);
      offset += chunk.length;
    }
    try {
      const transcript = await abortable(this.backend.transcribe(pcm), signal);
      throwIfAborted(signal);
      this.runtimeState = "warm";
      yield {
        type: "final",
        context: input.context,
        sequence: 0,
        transcript,
        language: input.language ?? this.options.language,
        usage: { audioInputMs },
      };
    } catch (error) {
      if (error instanceof VoiceProviderError) throw error;
      this.runtimeState = "failed";
      throw new VoiceProviderError({
        providerId: LOCAL_WHISPER_PROVIDER_ID,
        kind: "stt",
        category: "local-model",
        message: "Local Whisper transcription failed",
        retryable: true,
        cause: error,
      });
    }
  }
}
