import type { VoiceTurnContext } from "../../../../../shared/voice-orchestration";
import {
  cancelledProviderError,
  VoiceProviderError,
} from "../errors";
export { VoiceProviderError } from "../errors";
import { guardProviderStream } from "../stream-guard";
import type {
  AudioFrame,
  SpeechPlan,
  StreamingStt,
  StreamingTts,
  SttEvent,
  SttInput,
  VoiceProviderCapabilities,
  VoiceProviderHealth,
  VoiceProviderTelemetry,
  VoiceProviderUsage,
} from "../types";

export class DeterministicProviderClock {
  private currentMs: number;

  constructor(startAtMs = 0) {
    this.currentMs = startAtMs;
  }

  now = (): number => this.currentMs;

  async wait(delayMs: number): Promise<void> {
    this.currentMs += Math.max(0, delayMs);
    await Promise.resolve();
  }
}

interface FakeProviderCommonOptions {
  clock?: DeterministicProviderClock;
  health?: Partial<Omit<VoiceProviderHealth, "providerId" | "kind">>;
  healthDelayMs?: number;
  onTelemetry?: (telemetry: VoiceProviderTelemetry) => void;
}

export type FakeSttScriptItem =
  | {
      type: "partial" | "stable" | "final";
      delayMs?: number;
      sequence?: number;
      context?: VoiceTurnContext;
      transcript: string;
      stability?: number;
      language?: string;
      usage?: VoiceProviderUsage;
    }
  | {
      type: "usage";
      delayMs?: number;
      sequence?: number;
      context?: VoiceTurnContext;
      usage: VoiceProviderUsage;
    }
  | {
      type: "error";
      delayMs?: number;
      sequence?: number;
      context?: VoiceTurnContext;
      error: {
        category: VoiceProviderError["category"];
        retryable: boolean;
        retryAfterMs?: number;
        statusCode?: number;
      };
    };

export interface FakeSttProviderOptions extends FakeProviderCommonOptions {
  capabilities?: Partial<VoiceProviderCapabilities>;
  script?: FakeSttScriptItem[];
  failureAtIndex?: number;
  failure?: VoiceProviderError;
}

export interface FakeTtsScriptItem {
  delayMs?: number;
  sequence?: number;
  context?: VoiceTurnContext;
  segmentId?: string;
  timestampMs?: number;
  durationMs?: number;
  sampleRate?: number;
  channels?: number;
  encoding?: AudioFrame["encoding"];
  data?: Uint8Array;
  final?: boolean;
  usage?: VoiceProviderUsage;
}

export interface FakeTtsProviderOptions extends FakeProviderCommonOptions {
  capabilities?: Partial<VoiceProviderCapabilities>;
  script?: FakeTtsScriptItem[];
  failureAtIndex?: number;
  failure?: VoiceProviderError;
}

const DEFAULT_STT_SCRIPT: FakeSttScriptItem[] = [
  { type: "partial", transcript: "hel", stability: 0.4, delayMs: 20 },
  { type: "stable", transcript: "hello", stability: 0.9, delayMs: 20 },
  { type: "usage", usage: { audioInputMs: 600 }, delayMs: 5 },
  {
    type: "final",
    transcript: "hello",
    stability: 1,
    usage: { bytesSent: 38400 },
    delayMs: 20,
  },
];

const DEFAULT_TTS_SCRIPT: FakeTtsScriptItem[] = [
  {
    data: new Uint8Array([1, 2, 3]),
    timestampMs: 0,
    durationMs: 20,
    delayMs: 25,
  },
  {
    data: new Uint8Array([4, 5]),
    timestampMs: 20,
    durationMs: 20,
    final: true,
    usage: { audioOutputMs: 40, characters: 5 },
    delayMs: 20,
  },
];

function healthTelemetry(
  capabilities: VoiceProviderCapabilities,
  context: VoiceTurnContext,
  outcome: "success" | "cancelled" | "error",
  elapsedMs: number,
  errorCategory?: string,
): VoiceProviderTelemetry {
  return {
    providerId: capabilities.id,
    kind: capabilities.kind,
    locality: capabilities.locality,
    operation: "health",
    outcome,
    traceId: context.traceId,
    sessionId: context.sessionId,
    turnId: context.turnId,
    generation: context.generation,
    elapsedMs,
    outputCount: 0,
    lateOutputCount: 0,
    errorCategory,
  };
}

async function fakeHealth(
  capabilities: VoiceProviderCapabilities,
  context: VoiceTurnContext,
  signal: AbortSignal,
  clock: DeterministicProviderClock,
  options: FakeProviderCommonOptions,
): Promise<VoiceProviderHealth> {
  const startedAtMs = clock.now();
  if (signal.aborted) {
    const error = cancelledProviderError(capabilities.id, capabilities.kind);
    options.onTelemetry?.(
      healthTelemetry(capabilities, context, "cancelled", 0, error.category),
    );
    throw error;
  }
  await clock.wait(options.healthDelayMs ?? 5);
  if (signal.aborted) {
    const error = cancelledProviderError(capabilities.id, capabilities.kind);
    options.onTelemetry?.(
      healthTelemetry(
        capabilities,
        context,
        "cancelled",
        clock.now() - startedAtMs,
        error.category,
      ),
    );
    throw error;
  }
  const health: VoiceProviderHealth = {
    providerId: capabilities.id,
    kind: capabilities.kind,
    state: options.health?.state ?? "healthy",
    checkedAtMs: options.health?.checkedAtMs ?? clock.now(),
    reason: options.health?.reason,
    retryAtMs: options.health?.retryAtMs,
  };
  options.onTelemetry?.(
    healthTelemetry(
      capabilities,
      context,
      "success",
      clock.now() - startedAtMs,
    ),
  );
  return health;
}

export class FakeStreamingStt implements StreamingStt {
  readonly capabilities: VoiceProviderCapabilities & { kind: "stt" };
  private readonly clock: DeterministicProviderClock;

  constructor(private readonly options: FakeSttProviderOptions = {}) {
    this.clock = options.clock ?? new DeterministicProviderClock();
    this.capabilities = {
      id: options.capabilities?.id ?? "fake-stt",
      kind: "stt",
      locality: options.capabilities?.locality ?? "local",
      streaming: options.capabilities?.streaming ?? true,
      cancellable: options.capabilities?.cancellable ?? true,
      languages: options.capabilities?.languages ?? ["en-US"],
      sampleRates: options.capabilities?.sampleRates ?? [16000],
      encodings: options.capabilities?.encodings ?? ["pcm_f32le"],
      partialTranscripts: options.capabilities?.partialTranscripts ?? true,
      wordTimestamps: options.capabilities?.wordTimestamps ?? false,
      supportsResume: options.capabilities?.supportsResume ?? false,
    };
  }

  checkHealth(
    context: VoiceTurnContext,
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth> {
    return fakeHealth(
      this.capabilities,
      context,
      signal,
      this.clock,
      this.options,
    );
  }

  start(input: SttInput, signal: AbortSignal): AsyncIterable<SttEvent> {
    const source = this.rawStream(input.context);
    return guardProviderStream({
      capabilities: this.capabilities,
      context: input.context,
      signal,
      source,
      operation: "stt",
      isFinal: (event) => event.type === "final" || event.type === "error",
      getErrorCategory: (event) =>
        event.type === "error" ? event.error.category : undefined,
      now: this.clock.now,
      onTelemetry: this.options.onTelemetry,
    });
  }

  private async *rawStream(
    context: VoiceTurnContext,
  ): AsyncIterable<SttEvent> {
    const script = this.options.script ?? DEFAULT_STT_SCRIPT;
    for (let index = 0; index < script.length; index++) {
      if (this.options.failure && this.options.failureAtIndex === index)
        throw this.options.failure;
      const item = script[index];
      await this.clock.wait(item.delayMs ?? 0);
      const base = {
        context: item.context ?? context,
        sequence: item.sequence ?? index,
      };
      if (item.type === "usage") {
        yield { ...base, type: "usage", usage: item.usage };
      } else if (item.type === "error") {
        yield { ...base, type: "error", error: item.error };
      } else {
        yield {
          ...base,
          type: item.type,
          transcript: item.transcript,
          stability: item.stability,
          language: item.language,
          usage: item.usage,
        };
      }
    }
    if (this.options.failure && this.options.failureAtIndex === script.length)
      throw this.options.failure;
  }
}

export class FakeStreamingTts implements StreamingTts {
  readonly capabilities: VoiceProviderCapabilities & { kind: "tts" };
  private readonly clock: DeterministicProviderClock;

  constructor(private readonly options: FakeTtsProviderOptions = {}) {
    this.clock = options.clock ?? new DeterministicProviderClock();
    this.capabilities = {
      id: options.capabilities?.id ?? "fake-tts",
      kind: "tts",
      locality: options.capabilities?.locality ?? "local",
      streaming: options.capabilities?.streaming ?? true,
      cancellable: options.capabilities?.cancellable ?? true,
      languages: options.capabilities?.languages ?? ["en-US"],
      sampleRates: options.capabilities?.sampleRates ?? [24000],
      encodings: options.capabilities?.encodings ?? ["pcm_s16le"],
      voices: options.capabilities?.voices ?? [
        { id: "fake-voice", locale: "en-US" },
      ],
      supportsResume: options.capabilities?.supportsResume ?? false,
    };
  }

  checkHealth(
    context: VoiceTurnContext,
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth> {
    return fakeHealth(
      this.capabilities,
      context,
      signal,
      this.clock,
      this.options,
    );
  }

  synthesize(input: SpeechPlan, signal: AbortSignal): AsyncIterable<AudioFrame> {
    const source = this.rawStream(input);
    return guardProviderStream({
      capabilities: this.capabilities,
      context: input.context,
      signal,
      source,
      operation: "tts",
      isFinal: (frame) => frame.final,
      now: this.clock.now,
      onTelemetry: this.options.onTelemetry,
    });
  }

  private async *rawStream(input: SpeechPlan): AsyncIterable<AudioFrame> {
    const script = this.options.script ?? DEFAULT_TTS_SCRIPT;
    for (let index = 0; index < script.length; index++) {
      if (this.options.failure && this.options.failureAtIndex === index)
        throw this.options.failure;
      const item = script[index];
      await this.clock.wait(item.delayMs ?? 0);
      yield {
        type: "audio",
        context: item.context ?? input.context,
        segmentId: item.segmentId ?? input.segmentId,
        sequence: item.sequence ?? index,
        timestampMs: item.timestampMs ?? index * 20,
        durationMs: item.durationMs ?? 20,
        sampleRate: item.sampleRate ?? 24000,
        channels: item.channels ?? 1,
        encoding: item.encoding ?? "pcm_s16le",
        data: item.data ?? new Uint8Array([index + 1]),
        final: item.final ?? false,
        usage: item.usage,
      };
    }
    if (this.options.failure && this.options.failureAtIndex === script.length)
      throw this.options.failure;
  }
}
