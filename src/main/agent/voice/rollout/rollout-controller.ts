import type { VoiceFeatureFlags } from "../../../../shared/voice-orchestration";
import type { VoiceDiagnostics } from "../observability";

export type VoiceRolloutSignal =
  | "v3-shadow-divergence"
  | "v3-media-privacy"
  | "v3-semantic-safety"
  | "v3-provider-safety"
  | "v3-heard-state"
  | "v3-action-safety"
  | "v3-recovery"
  | "state-violation"
  | "credential-privacy"
  | "post-cancel-output"
  | "provider-crash"
  | "echo-self-trigger"
  | "slo-regression"
  | "permission-anomaly";

export interface VoiceRolloutControllerOptions {
  installationId: string;
  getFlags: () => VoiceFeatureFlags;
  setFlags: (flags: VoiceFeatureFlags) => void;
  diagnostics?: VoiceDiagnostics;
  now?: () => number;
  windowMs?: number;
  thresholds?: Partial<Record<VoiceRolloutSignal, number>>;
}

export interface VoiceRollbackRecord {
  signal:
    | VoiceRolloutSignal
    | "kill-switch"
    | "dependency-guard";
  reason: string;
  disabledFlags: Array<keyof VoiceFeatureFlags>;
  occurredAtMs: number;
}

const DEFAULT_THRESHOLDS: Record<VoiceRolloutSignal, number> = {
  "v3-shadow-divergence": 1,
  "v3-media-privacy": 1,
  "v3-semantic-safety": 1,
  "v3-provider-safety": 1,
  "v3-heard-state": 1,
  "v3-action-safety": 1,
  "v3-recovery": 1,
  "state-violation": 1,
  "credential-privacy": 1,
  "post-cancel-output": 2,
  "provider-crash": 3,
  "echo-self-trigger": 2,
  "slo-regression": 5,
  "permission-anomaly": 1,
};

const AFFECTED_FLAGS: Record<VoiceRolloutSignal, Array<keyof VoiceFeatureFlags>> = {
  "v3-shadow-divergence": ["v3ShadowSession"],
  "v3-media-privacy": ["v3ContinuousMedia"],
  "v3-semantic-safety": ["v3SemanticTurn"],
  "v3-provider-safety": ["v3ProviderEffects"],
  "v3-heard-state": ["v3HeardState"],
  "v3-action-safety": ["v3ReadActions", "v3WriteActions"],
  "v3-recovery": [
    "v3ShadowSession",
    "v3ContinuousMedia",
    "v3SemanticTurn",
    "v3ProviderEffects",
    "v3HeardState",
    "v3ReadActions",
    "v3WriteActions",
  ],
  "state-violation": ["eventOrchestration"],
  "credential-privacy": ["cloudStt", "cloudTts", "autoProviderSelection"],
  "post-cancel-output": [
    "streamingStt",
    "cloudStt",
    "unifiedSpeaker",
    "cloudTts",
    "naturalBargeIn",
    "autoProviderSelection",
  ],
  "provider-crash": ["streamingStt", "cloudStt", "unifiedSpeaker", "cloudTts", "autoProviderSelection"],
  "echo-self-trigger": ["naturalBargeIn"],
  "slo-regression": ["autoProviderSelection"],
  "permission-anomaly": [
    "structuredTools",
    "v3ReadActions",
    "v3WriteActions",
  ],
};

export const VOICE_FLAG_DEPENDENCIES: Readonly<
  Partial<
    Record<
      keyof VoiceFeatureFlags,
      readonly (keyof VoiceFeatureFlags)[]
    >
  >
> = {
  v3SemanticTurn: ["v3ContinuousMedia"],
  v3ProviderEffects: ["v3SemanticTurn"],
  v3HeardState: ["v3ProviderEffects"],
  v3ReadActions: ["v3SemanticTurn", "v3ProviderEffects"],
  v3WriteActions: [
    "v3ReadActions",
    "v3ProviderEffects",
    "v3HeardState",
  ],
};

/** Local canary guard. It can only turn affected rollout flags off. */
export class VoiceRolloutController {
  readonly cohort: number;
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly thresholds: Record<VoiceRolloutSignal, number>;
  private readonly signals = new Map<VoiceRolloutSignal, number[]>();
  private readonly disabled = new Set<keyof VoiceFeatureFlags>();
  private lastRollback?: VoiceRollbackRecord;

  constructor(private readonly options: VoiceRolloutControllerOptions) {
    this.now = options.now ?? Date.now;
    this.windowMs = Math.max(10_000, options.windowMs ?? 5 * 60_000);
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
    this.cohort = stableCohort(options.installationId);
    if (!this.reconcileDependencies("startup dependency guard")) {
      this.publish();
    }
  }

  eligible(percent: number): boolean {
    const bounded = Math.max(0, Math.min(100, Math.floor(percent)));
    return this.cohort < bounded;
  }

  record(
    signal: VoiceRolloutSignal,
    detail: string = signal,
    affectedOverride?: Array<keyof VoiceFeatureFlags>,
  ): VoiceRollbackRecord | undefined {
    const now = this.now();
    const history = (this.signals.get(signal) ?? []).filter(
      (timestamp) => timestamp >= now - this.windowMs,
    );
    history.push(now);
    this.signals.set(signal, history);
    if (history.length < this.thresholds[signal]) return undefined;
    history.length = 0;
    return this.disable(signal, detail, affectedOverride ?? AFFECTED_FLAGS[signal]);
  }

  killSwitch(
    flags: Array<keyof VoiceFeatureFlags>,
    reason = "operator kill switch",
  ): VoiceRollbackRecord | undefined {
    return this.disable("kill-switch", reason, flags);
  }

  reconcileDependencies(
    reason = "rollout dependency guard",
  ): VoiceRollbackRecord | undefined {
    const current = this.options.getFlags();
    const invalid = invalidEnabledFlags(current);
    if (invalid.length === 0) return undefined;
    return this.disable(
      "dependency-guard",
      reason,
      invalid,
    );
  }

  snapshot(): {
    cohort: number;
    disabledFlags: string[];
    lastRollbackReason?: string;
    lastRollbackAtMs?: number;
  } {
    return {
      cohort: this.cohort,
      disabledFlags: [...this.disabled].sort(),
      lastRollbackReason: this.lastRollback?.reason,
      lastRollbackAtMs: this.lastRollback?.occurredAtMs,
    };
  }

  lastRollbackRecord(): VoiceRollbackRecord | undefined {
    return this.lastRollback
      ? { ...this.lastRollback, disabledFlags: [...this.lastRollback.disabledFlags] }
      : undefined;
  }

  private disable(
    signal: VoiceRollbackRecord["signal"],
    reason: string,
    affected: Array<keyof VoiceFeatureFlags>,
  ): VoiceRollbackRecord | undefined {
    const current = this.options.getFlags();
    const next = { ...current };
    const changed: Array<keyof VoiceFeatureFlags> = [];
    for (const flag of expandWithDependents(affected)) {
      if (next[flag] === true) {
        next[flag] = false;
        changed.push(flag);
        this.disabled.add(flag);
      }
    }
    if (!changed.length) {
      this.publish();
      return undefined;
    }
    this.options.setFlags(next);
    this.lastRollback = {
      signal,
      reason: boundedReason(reason),
      disabledFlags: changed,
      occurredAtMs: this.now(),
    };
    this.publish();
    return this.lastRollbackRecord();
  }

  private publish(): void {
    this.options.diagnostics?.setRollout(this.snapshot());
  }
}

export function invalidEnabledFlags(
  flags: VoiceFeatureFlags,
): Array<keyof VoiceFeatureFlags> {
  const invalid: Array<keyof VoiceFeatureFlags> = [];
  for (const [
    flag,
    dependencies,
  ] of Object.entries(VOICE_FLAG_DEPENDENCIES) as Array<
    [
      keyof VoiceFeatureFlags,
      readonly (keyof VoiceFeatureFlags)[],
    ]
  >) {
    if (
      flags[flag] === true &&
      dependencies.some(
        (dependency) => flags[dependency] !== true,
      )
    ) {
      invalid.push(flag);
    }
  }
  return invalid.sort();
}

function expandWithDependents(
  roots: readonly (keyof VoiceFeatureFlags)[],
): Array<keyof VoiceFeatureFlags> {
  const expanded = new Set<keyof VoiceFeatureFlags>(roots);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [
      dependent,
      dependencies,
    ] of Object.entries(VOICE_FLAG_DEPENDENCIES) as Array<
      [
        keyof VoiceFeatureFlags,
        readonly (keyof VoiceFeatureFlags)[],
      ]
    >) {
      if (
        !expanded.has(dependent) &&
        dependencies.some((dependency) =>
          expanded.has(dependency),
        )
      ) {
        expanded.add(dependent);
        changed = true;
      }
    }
  }
  return [...expanded];
}

export function stableCohort(installationId: string): number {
  // FNV-1a gives a stable, dependency-free 0..99 bucket. The identifier never
  // leaves the machine and is not included in diagnostics.
  let hash = 0x811c9dc5;
  for (let index = 0; index < installationId.length; index++) {
    hash ^= installationId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

function boundedReason(reason: string): string {
  return String(reason)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}
