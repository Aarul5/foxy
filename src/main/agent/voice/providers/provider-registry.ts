import type { VoiceTurnContext } from "../../../../shared/voice-orchestration";
import {
  asVoiceProviderError,
  cancelledProviderError,
  VoiceProviderError,
} from "./errors";
import type {
  AudioFrame,
  SpeechPlan,
  StreamingStt,
  StreamingTts,
  SttEvent,
  SttInput,
  VoiceProviderCapabilities,
  VoiceProviderHealth,
  VoiceProviderKind,
} from "./types";
import type { LocalProviderRuntimeState } from "./stt/local-whisper-batch";

export type ProviderCircuitState = "closed" | "open" | "half-open";

export interface ManagedProviderLifecycle {
  getRuntimeState?(): LocalProviderRuntimeState;
  warmup?(): Promise<void>;
  restart?(): Promise<void>;
  dispose?(): void;
}

export type RegisteredVoiceProvider =
  | (StreamingStt & ManagedProviderLifecycle)
  | (StreamingTts & ManagedProviderLifecycle);

export interface ProviderRegistryOptions {
  now?: () => number;
  failureThreshold?: number;
  circuitCooldownMs?: number;
  onStateChange?: (snapshot: ProviderRegistrySnapshot) => void;
}

export interface ProviderRegistrySnapshot {
  providerId: string;
  kind: VoiceProviderKind;
  capabilities: VoiceProviderCapabilities;
  runtimeState: LocalProviderRuntimeState;
  circuitState: ProviderCircuitState;
  consecutiveFailures: number;
  restartCount: number;
  circuitOpenedAtMs?: number;
  retryAtMs?: number;
  lastHealth?: VoiceProviderHealth;
}

interface ProviderRecord {
  provider: RegisteredVoiceProvider;
  runtimeState: LocalProviderRuntimeState;
  circuitState: ProviderCircuitState;
  consecutiveFailures: number;
  restartCount: number;
  circuitOpenedAtMs?: number;
  retryAtMs?: number;
  lastHealth?: VoiceProviderHealth;
  warmPromise: Promise<void> | null;
  supervision: Promise<void> | null;
}

export class VoiceProviderRegistry {
  private readonly records = new Map<string, ProviderRecord>();
  private readonly now: () => number;
  private readonly failureThreshold: number;
  private readonly circuitCooldownMs: number;
  private disposed = false;

  constructor(private readonly options: ProviderRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 2);
    this.circuitCooldownMs = Math.max(1, options.circuitCooldownMs ?? 30_000);
  }

  register(provider: RegisteredVoiceProvider): void {
    this.assertActive();
    const id = provider.capabilities.id;
    if (this.records.has(id)) throw new Error(`voice provider already registered: ${id}`);
    this.records.set(id, {
      provider,
      runtimeState: provider.getRuntimeState?.() ?? "installed",
      circuitState: "closed",
      consecutiveFailures: 0,
      restartCount: 0,
      warmPromise: null,
      supervision: null,
    });
    this.publish(this.requireRecord(id));
  }

  getStt(providerId: string): StreamingStt & ManagedProviderLifecycle {
    const record = this.requireRunnable(providerId, "stt");
    return record.provider as StreamingStt & ManagedProviderLifecycle;
  }

  getTts(providerId: string): StreamingTts & ManagedProviderLifecycle {
    const record = this.requireRunnable(providerId, "tts");
    return record.provider as StreamingTts & ManagedProviderLifecycle;
  }

  list(): ProviderRegistrySnapshot[] {
    this.assertActive();
    return Array.from(this.records.values(), (record) => this.snapshot(record));
  }

  getSnapshot(providerId: string): ProviderRegistrySnapshot {
    return this.snapshot(this.requireRecord(providerId));
  }

  async warmup(providerId: string): Promise<void> {
    const record = this.requireRecord(providerId);
    if (record.runtimeState === "warm") return;
    if (record.warmPromise) return record.warmPromise;
    record.runtimeState = "loading";
    this.publish(record);
    record.warmPromise = Promise.resolve()
      .then(() => record.provider.warmup?.())
      .then(
        () => {
          record.runtimeState = record.provider.getRuntimeState?.() ?? "warm";
          this.recordSuccess(record);
        },
        (error) => {
          record.runtimeState = "failed";
          this.recordFailure(record, error);
          this.scheduleRestart(record);
          throw asVoiceProviderError(
            error,
            record.provider.capabilities.id,
            record.provider.capabilities.kind,
          );
        },
      )
      .finally(() => {
        record.warmPromise = null;
        this.publish(record);
      });
    return record.warmPromise;
  }

  async checkHealth(
    providerId: string,
    context: VoiceTurnContext,
    signal: AbortSignal,
  ): Promise<VoiceProviderHealth> {
    const record = this.requireRecord(providerId);
    if (signal.aborted)
      throw cancelledProviderError(providerId, record.provider.capabilities.kind);
    if (record.circuitState === "open") {
      if ((record.retryAtMs ?? Infinity) > this.now()) {
        return {
          providerId,
          kind: record.provider.capabilities.kind,
          state: "unavailable",
          checkedAtMs: this.now(),
          reason: "provider circuit open",
          retryAtMs: record.retryAtMs,
        };
      }
      record.circuitState = "half-open";
      this.publish(record);
    }
    try {
      const health = await record.provider.checkHealth(context, signal);
      record.lastHealth = { ...health };
      record.runtimeState =
        record.provider.getRuntimeState?.() ??
        (health.state === "healthy" ? "warm" : record.runtimeState);
      if (record.circuitState === "half-open") {
        if (health.state === "healthy" || health.state === "degraded") {
          this.recordSuccess(record);
        } else {
          this.recordFailure(record, health.state);
        }
      } else {
        this.publish(record);
      }
      return { ...health };
    } catch (error) {
      const normalized = asVoiceProviderError(
        error,
        providerId,
        record.provider.capabilities.kind,
      );
      if (normalized.category !== "cancelled") this.recordFailure(record, normalized);
      throw normalized;
    }
  }

  startStt(
    providerId: string,
    input: SttInput,
    signal: AbortSignal,
  ): AsyncIterable<SttEvent> {
    const record = this.requireRunnable(providerId, "stt");
    const source = (record.provider as StreamingStt).start(input, signal);
    return this.supervise(record, source, signal);
  }

  startTts(
    providerId: string,
    input: SpeechPlan,
    signal: AbortSignal,
  ): AsyncIterable<AudioFrame> {
    const record = this.requireRunnable(providerId, "tts");
    const source = (record.provider as StreamingTts).synthesize(input, signal);
    return this.supervise(record, source, signal);
  }

  reportFailure(providerId: string, error: unknown): void {
    const record = this.requireRecord(providerId);
    this.recordFailure(record, error);
    this.scheduleRestart(record);
  }

  reportSuccess(providerId: string): void {
    this.recordSuccess(this.requireRecord(providerId));
  }

  async whenIdle(): Promise<void> {
    await Promise.all(
      Array.from(this.records.values(), (record) => record.supervision).filter(
        (promise): promise is Promise<void> => promise !== null,
      ),
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const record of this.records.values()) record.provider.dispose?.();
  }

  private async *supervise<T>(
    record: ProviderRecord,
    source: AsyncIterable<T>,
    signal: AbortSignal,
  ): AsyncIterable<T> {
    try {
      for await (const value of source) yield value;
      this.recordSuccess(record);
    } catch (error) {
      const normalized = asVoiceProviderError(
        error,
        record.provider.capabilities.id,
        record.provider.capabilities.kind,
      );
      if (normalized.category !== "cancelled" && !signal.aborted) {
        this.recordFailure(record, normalized);
        this.scheduleRestart(record);
      }
      throw normalized;
    }
  }

  private scheduleRestart(record: ProviderRecord): void {
    if (
      record.supervision ||
      !record.provider.restart ||
      record.circuitState === "open"
    ) {
      return;
    }
    record.runtimeState = "loading";
    record.supervision = Promise.resolve()
      .then(() => record.provider.restart?.())
      .then(
        () => {
          record.restartCount++;
          record.runtimeState = record.provider.getRuntimeState?.() ?? "warm";
          this.publish(record);
        },
        (error) => {
          record.runtimeState = "failed";
          this.recordFailure(record, error);
        },
      )
      .finally(() => {
        record.supervision = null;
      });
    this.publish(record);
  }

  private recordSuccess(record: ProviderRecord): void {
    record.consecutiveFailures = 0;
    record.circuitState = "closed";
    record.circuitOpenedAtMs = undefined;
    record.retryAtMs = undefined;
    this.publish(record);
  }

  private recordFailure(record: ProviderRecord, _error: unknown): void {
    record.consecutiveFailures++;
    if (record.consecutiveFailures >= this.failureThreshold) {
      record.circuitState = "open";
      record.circuitOpenedAtMs = this.now();
      record.retryAtMs = record.circuitOpenedAtMs + this.circuitCooldownMs;
    }
    this.publish(record);
  }

  private requireRunnable(
    providerId: string,
    kind: VoiceProviderKind,
  ): ProviderRecord {
    const record = this.requireRecord(providerId, kind);
    if (record.provider.capabilities.kind !== kind) {
      throw new VoiceProviderError({
        providerId,
        kind,
        category: "configuration",
        message: `Configured provider is not a ${kind.toUpperCase()} provider`,
      });
    }
    if (record.circuitState === "open" && (record.retryAtMs ?? Infinity) <= this.now()) {
      record.circuitState = "half-open";
      this.publish(record);
    }
    if (record.circuitState !== "closed") {
      throw new VoiceProviderError({
        providerId,
        kind,
        category: "local-resource",
        message:
          record.circuitState === "half-open"
            ? "Provider requires a health probe before reuse"
            : "Provider circuit is open",
        retryable: true,
        retryAfterMs: record.retryAtMs,
      });
    }
    if (record.runtimeState === "loading") {
      throw new VoiceProviderError({
        providerId,
        kind,
        category: "local-resource",
        message: "Provider is restarting",
        retryable: true,
      });
    }
    return record;
  }

  private requireRecord(
    providerId: string,
    expectedKind: VoiceProviderKind = "stt",
  ): ProviderRecord {
    this.assertActive();
    const record = this.records.get(providerId);
    if (!record) {
      throw new VoiceProviderError({
        providerId,
        kind: expectedKind,
        category: "configuration",
        message: "Voice provider is not registered",
      });
    }
    return record;
  }

  private snapshot(record: ProviderRecord): ProviderRegistrySnapshot {
    return {
      providerId: record.provider.capabilities.id,
      kind: record.provider.capabilities.kind,
      capabilities: {
        ...record.provider.capabilities,
        languages: [...record.provider.capabilities.languages],
        sampleRates: [...record.provider.capabilities.sampleRates],
        encodings: [...record.provider.capabilities.encodings],
        voices: record.provider.capabilities.voices?.map((voice) => ({
          ...voice,
          styles: voice.styles ? [...voice.styles] : undefined,
        })),
      },
      runtimeState: record.runtimeState,
      circuitState: record.circuitState,
      consecutiveFailures: record.consecutiveFailures,
      restartCount: record.restartCount,
      circuitOpenedAtMs: record.circuitOpenedAtMs,
      retryAtMs: record.retryAtMs,
      lastHealth: record.lastHealth ? { ...record.lastHealth } : undefined,
    };
  }

  private publish(record: ProviderRecord): void {
    this.options.onStateChange?.(this.snapshot(record));
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("voice provider registry is disposed");
  }
}
