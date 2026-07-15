import {
  cancelledProviderError,
  VoiceProviderError,
} from "../errors";
import { guardProviderStream } from "../stream-guard";
import type {
  SttEvent,
  SttInput,
  StreamingStt,
  VoiceProviderCapabilities,
  VoiceProviderHealth,
  VoiceProviderTelemetry,
} from "../types";
import type { LocalProviderRuntimeState } from "./local-whisper-batch";
import { TranscriptStabilityNormalizer } from "./transcript-stability";
import type {
  FramedWhisperResult,
  FramedWhisperTurn,
} from "../../whisper/framed-worker";

export const LOCAL_WHISPER_STREAMING_PROVIDER_ID =
  "local-whisper-streaming";

export interface StreamingWhisperBackend {
  isWarm(): boolean;
  warmup(): Promise<void>;
  checkHealth(signal: AbortSignal): Promise<void>;
  startTurn(
    context: SttInput["context"],
    language?: string,
  ): Promise<FramedWhisperTurn>;
  restart(): Promise<void>;
  dispose(): void;
}

export interface LocalWhisperStreamingOptions {
  now?: () => number;
  onTelemetry?: (event: VoiceProviderTelemetry) => void;
}

class OutputQueue implements AsyncIterable<SttEvent> {
  private values: SttEvent[] = [];
  private waiters: Array<{
    resolve: (result: IteratorResult<SttEvent>) => void;
    reject: (error: Error) => void;
  }> = [];
  private closed = false;
  private failure: Error | null = null;

  push(value: SttEvent): void {
    if (this.closed || this.failure) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value, done: false });
    else this.values.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter.resolve({ value: undefined, done: true });
  }

  fail(error: Error): void {
    if (this.closed || this.failure) return;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  [Symbol.asyncIterator](): AsyncIterator<SttEvent> {
    return {
      next: () => {
        if (this.values.length)
          return Promise.resolve({ value: this.values.shift()!, done: false });
        if (this.failure) return Promise.reject(this.failure);
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) =>
          this.waiters.push({ resolve, reject }),
        );
      },
      return: async () => {
        this.close();
        return { value: undefined, done: true };
      },
    };
  }
}

export class LocalWhisperStreamingAdapter implements StreamingStt {
  readonly capabilities: VoiceProviderCapabilities & { kind: "stt" } = {
    id: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
    kind: "stt",
    locality: "local",
    streaming: true,
    cancellable: true,
    languages: ["en", "en-US"],
    sampleRates: [16_000],
    encodings: ["pcm_f32le"],
    partialTranscripts: true,
    wordTimestamps: false,
    supportsResume: false,
  };

  private runtimeState: LocalProviderRuntimeState = "installed";
  private warmPromise: Promise<void> | null = null;

  constructor(
    private readonly backend: StreamingWhisperBackend,
    private readonly options: LocalWhisperStreamingOptions = {},
  ) {}

  getRuntimeState(): LocalProviderRuntimeState {
    return this.runtimeState;
  }

  async warmup(): Promise<void> {
    if (this.runtimeState === "warm" && this.backend.isWarm()) return;
    if (this.warmPromise) return this.warmPromise;
    this.runtimeState = "loading";
    this.warmPromise = this.backend
      .warmup()
      .then(
        () => {
          this.runtimeState = "warm";
        },
        (error) => {
          this.runtimeState = "failed";
          throw new VoiceProviderError({
            providerId: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
            kind: "stt",
            category: "local-model",
            message: "Streaming Whisper warm-up failed",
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
    this.runtimeState = "loading";
    try {
      await this.backend.restart();
      this.runtimeState = "warm";
    } catch (error) {
      this.runtimeState = "failed";
      throw error;
    }
  }

  dispose(): void {
    this.backend.dispose();
    this.runtimeState = "installed";
    this.warmPromise = null;
  }

  async checkHealth(
    _context: SttInput["context"],
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth> {
    if (signal.aborted)
      throw cancelledProviderError(LOCAL_WHISPER_STREAMING_PROVIDER_ID, "stt");
    if (!this.backend.isWarm()) {
      return {
        providerId: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
        kind: "stt",
        state: "degraded",
        checkedAtMs: (this.options.now ?? Date.now)(),
        reason: "streaming model installed but not loaded",
      };
    }
    try {
      await this.backend.checkHealth(signal);
      this.runtimeState = "warm";
      return {
        providerId: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
        kind: "stt",
        state: "healthy",
        checkedAtMs: (this.options.now ?? Date.now)(),
      };
    } catch (error) {
      if (signal.aborted)
        throw cancelledProviderError(
          LOCAL_WHISPER_STREAMING_PROVIDER_ID,
          "stt",
        );
      this.runtimeState = "failed";
      throw new VoiceProviderError({
        providerId: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
        kind: "stt",
        category: "local-model",
        message: "Streaming Whisper health check failed",
        retryable: true,
        cause: error,
      });
    }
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
    if (signal.aborted)
      throw cancelledProviderError(LOCAL_WHISPER_STREAMING_PROVIDER_ID, "stt");
    const turn = await this.backend.startTurn(input.context, input.language);
    const output = new OutputQueue();
    const normalizer = new TranscriptStabilityNormalizer();
    let outputSequence = 0;
    let lastWorkerSequence = -1;
    let audioInputMs = 0;
    let finalSeen = false;
    const onAbort = () => {
      void turn.cancel();
      output.fail(
        cancelledProviderError(LOCAL_WHISPER_STREAMING_PROVIDER_ID, "stt"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });

    void (async () => {
      try {
        for await (const frame of input.frames) {
          if (signal.aborted) throw cancelledProviderError(LOCAL_WHISPER_STREAMING_PROVIDER_ID, "stt");
          audioInputMs += frame.durationMs;
          await turn.push(frame);
        }
        await turn.endpoint();
      } catch (error) {
        await turn.cancel().catch(() => {});
        output.fail(
          error instanceof VoiceProviderError
            ? error
            : new VoiceProviderError({
                providerId: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
                kind: "stt",
                category: signal.aborted ? "cancelled" : "protocol",
                message: signal.aborted
                  ? "Streaming Whisper cancelled"
                  : "Streaming Whisper input failed",
                retryable: !signal.aborted,
                cause: error,
              }),
        );
      }
    })();

    void (async () => {
      try {
        for await (const result of turn.events) {
          validateWorkerSequence(result, lastWorkerSequence);
          lastWorkerSequence = result.sequence;
          if (result.kind === "cancelled") {
            throw cancelledProviderError(
              LOCAL_WHISPER_STREAMING_PROVIDER_ID,
              "stt",
            );
          }
          if (result.kind === "error") {
            throw new VoiceProviderError({
              providerId: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
              kind: "stt",
              category: "local-model",
              message: "Streaming Whisper inference failed",
              retryable: true,
            });
          }
          for (const normalized of normalizer.accept(
            result.kind,
            result.text ?? "",
          )) {
            const event: SttEvent = {
              type: normalized.type,
              context: input.context,
              sequence: outputSequence++,
              transcript: normalized.transcript,
              stability: normalized.stability,
              language: input.language,
              revisesStablePrefix: normalized.revisesStablePrefix,
              usage:
                normalized.type === "final" ? { audioInputMs } : undefined,
            };
            output.push(event);
            if (normalized.type === "final") finalSeen = true;
          }
          if (result.kind === "final") {
            output.close();
            return;
          }
        }
        if (!finalSeen) {
          throw new VoiceProviderError({
            providerId: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
            kind: "stt",
            category: "invalid-response",
            message: "Streaming Whisper ended without a final transcript",
          });
        }
      } catch (error) {
        output.fail(
          error instanceof VoiceProviderError
            ? error
            : new VoiceProviderError({
                providerId: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
                kind: "stt",
                category: "protocol",
                message: "Streaming Whisper output failed",
                retryable: true,
                cause: error,
              }),
        );
      }
    })();

    try {
      for await (const event of output) yield event;
      this.runtimeState = "warm";
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!finalSeen) await turn.cancel().catch(() => {});
    }
  }
}

function validateWorkerSequence(
  result: FramedWhisperResult,
  previous: number,
): void {
  if (!Number.isSafeInteger(result.sequence) || result.sequence <= previous) {
    throw new VoiceProviderError({
      providerId: LOCAL_WHISPER_STREAMING_PROVIDER_ID,
      kind: "stt",
      category: "protocol",
      message: "Streaming Whisper result sequence did not advance",
    });
  }
}
