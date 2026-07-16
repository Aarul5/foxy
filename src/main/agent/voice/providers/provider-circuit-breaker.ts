import { asVoiceProviderError } from "./errors";
import type { VoiceProviderKind } from "./types";

export interface ProviderCircuitKey {
  providerId: string;
  profileId: string;
  kind: VoiceProviderKind;
}

export interface ProviderCircuitSnapshot extends ProviderCircuitKey {
  state: "closed" | "open" | "half-open";
  weightedFailures: number;
  consecutiveFailures: number;
  openedAtMs?: number;
  retryAtMs?: number;
  reason?: string;
}

export interface ProfileCircuitBreakerOptions {
  now?: () => number;
  threshold?: number;
  cooldownMs?: number;
  onChange?: (snapshot: ProviderCircuitSnapshot) => void;
}

/** Circuit identity includes provider, credential profile, and speech leg. */
export class ProfileProviderCircuitBreaker {
  private readonly states = new Map<string, ProviderCircuitSnapshot>();
  private readonly now: () => number;
  private readonly threshold: number;
  private readonly cooldownMs: number;

  constructor(private readonly options: ProfileCircuitBreakerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.threshold = Math.max(1, options.threshold ?? 3);
    this.cooldownMs = Math.max(1_000, options.cooldownMs ?? 30_000);
  }

  snapshot(key: ProviderCircuitKey): ProviderCircuitSnapshot {
    return { ...this.require(key) };
  }

  list(): ProviderCircuitSnapshot[] {
    return [...this.states.values()].map((state) => ({ ...state }));
  }

  recordSuccess(key: ProviderCircuitKey): void {
    const state = this.require(key);
    state.state = "closed";
    state.weightedFailures = 0;
    state.consecutiveFailures = 0;
    state.openedAtMs = undefined;
    state.retryAtMs = undefined;
    state.reason = undefined;
    this.publish(state);
  }

  recordFailure(key: ProviderCircuitKey, error: unknown): void {
    const state = this.require(key);
    // Provider failures may cross worker/VM boundaries where instanceof is not
    // reliable. Accept only the small, validated structural subset needed by
    // the circuit; response bodies/messages are intentionally ignored.
    const normalized = circuitError(error, key);
    if (normalized.category === "cancelled") return;
    state.consecutiveFailures += 1;
    state.weightedFailures +=
      normalized.category === "authentication"
        ? this.threshold
        : normalized.category === "rate-limit" || normalized.category === "quota"
          ? Math.max(2, this.threshold - 1)
          : 1;
    state.reason = normalized.category;
    if (state.weightedFailures >= this.threshold) {
      state.state = "open";
      state.openedAtMs = this.now();
      state.retryAtMs =
        normalized.category === "authentication"
          ? undefined
          : normalized.retryAfterMs
            ? this.now() + normalized.retryAfterMs
            : this.now() + this.cooldownMs;
    }
    this.publish(state);
  }

  beginProbe(key: ProviderCircuitKey, activeTurn: boolean): boolean {
    const state = this.require(key);
    if (activeTurn || state.state !== "open") return false;
    if (state.retryAtMs === undefined || state.retryAtMs > this.now()) return false;
    state.state = "half-open";
    this.publish(state);
    return true;
  }

  finishProbe(key: ProviderCircuitKey, healthy: boolean): void {
    const state = this.require(key);
    if (state.state !== "half-open") return;
    if (healthy) this.recordSuccess(key);
    else {
      state.state = "open";
      state.openedAtMs = this.now();
      state.retryAtMs = this.now() + this.cooldownMs;
      state.reason = "probe-failed";
      this.publish(state);
    }
  }

  profileChanged(providerId: string, profileId: string, kind?: VoiceProviderKind): void {
    for (const state of this.states.values()) {
      if (
        state.providerId === providerId &&
        state.profileId === profileId &&
        (!kind || state.kind === kind)
      ) {
        this.recordSuccess(state);
      }
    }
  }

  private require(key: ProviderCircuitKey): ProviderCircuitSnapshot {
    const id = `${key.providerId}:${key.profileId}:${key.kind}`;
    let state = this.states.get(id);
    if (!state) {
      state = {
        ...key,
        state: "closed",
        weightedFailures: 0,
        consecutiveFailures: 0,
      };
      this.states.set(id, state);
    }
    return state;
  }

  private publish(state: ProviderCircuitSnapshot): void {
    this.options.onChange?.({ ...state });
  }
}

function circuitError(
  error: unknown,
  key: ProviderCircuitKey,
): { category: string; retryAfterMs?: number } {
  if (error && typeof error === "object") {
    const value = error as { category?: unknown; retryAfterMs?: unknown };
    if (
      typeof value.category === "string" &&
      [
        "configuration",
        "authentication",
        "unsupported-capability",
        "network",
        "offline",
        "rate-limit",
        "quota",
        "timeout",
        "provider",
        "server",
        "local-model",
        "local-resource",
        "cancelled",
        "protocol",
        "invalid-response",
      ].includes(value.category)
    ) {
      return {
        category: value.category,
        retryAfterMs:
          typeof value.retryAfterMs === "number" &&
          Number.isFinite(value.retryAfterMs) &&
          value.retryAfterMs >= 0
            ? value.retryAfterMs
            : undefined,
      };
    }
  }
  return asVoiceProviderError(error, key.providerId, key.kind);
}
