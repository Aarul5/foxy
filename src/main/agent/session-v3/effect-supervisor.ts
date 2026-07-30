import { createHash } from "crypto";
import type { SessionEffectProposal } from "./decider";
import {
  type SessionEventStore,
  type StoredEffect,
} from "./event-store";
import { canonicalSessionJson } from "./events";

export type EffectGenerationPolicy = "current" | "target" | "session";

export interface EffectRunContext {
  effect: StoredEffect;
  signal: AbortSignal;
}

export interface EffectRunResult {
  outcomeCategory?: string;
  resultRef?: string;
}

export interface SessionEffectRunner {
  kind: SessionEffectProposal["kind"];
  generationPolicy: EffectGenerationPolicy;
  run(
    input: SessionEffectProposal,
    context: EffectRunContext,
  ): Promise<EffectRunResult | void>;
}

export interface EffectAuthority {
  currentGenerationId(): number;
}

export interface EffectSupervisorOptions {
  store: SessionEventStore;
  runners?: Iterable<SessionEffectRunner>;
  now?: () => number;
  onQuarantined?: (
    effect: StoredEffect,
    reason: "stale_before_start" | "late_result",
  ) => void;
  onSettled?: (effect: StoredEffect) => void;
  onSupervisorError?: (effectId: string, error: unknown) => void;
}

export interface EffectLaunch {
  effectId: string;
  started: Promise<void>;
  completed: Promise<void>;
}

interface ActiveEffect {
  effect: StoredEffect;
  controller: AbortController;
}

export class EffectSupervisor {
  private readonly runners = new Map<string, SessionEffectRunner>();
  private readonly tasks = new Map<string, EffectLaunch>();
  private readonly active = new Map<string, ActiveEffect>();
  private readonly now: () => number;
  private disposed = false;

  constructor(private readonly options: EffectSupervisorOptions) {
    this.now = options.now ?? Date.now;
    for (const runner of options.runners ?? []) this.register(runner);
  }

  register(runner: SessionEffectRunner): void {
    if (this.runners.has(runner.kind)) {
      throw new Error(`Duplicate V3 effect runner: ${runner.kind}`);
    }
    this.runners.set(runner.kind, runner);
  }

  launch(
    effect: StoredEffect,
    input: SessionEffectProposal,
    authority: EffectAuthority,
  ): EffectLaunch {
    if (this.disposed) {
      throw new Error("V3 effect supervisor is disposed");
    }
    const existing = this.tasks.get(effect.effectId);
    if (existing) return existing;
    let signalStarted = (): void => {};
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const completed = this.execute(
      effect,
      input,
      authority,
      signalStarted,
    ).catch((error) => {
      this.options.onSupervisorError?.(effect.effectId, error);
    });
    const launch = { effectId: effect.effectId, started, completed };
    this.tasks.set(effect.effectId, launch);
    void completed.finally(() => {
      signalStarted();
      if (this.tasks.get(effect.effectId) === launch) {
        this.tasks.delete(effect.effectId);
      }
    });
    return launch;
  }

  async cancelGeneration(generationId: number, reason: string): Promise<void> {
    const matching = [...this.active.values()].filter(
      ({ effect }) =>
        effect.generationId === generationId &&
        this.runners.get(effect.kind)?.generationPolicy === "current",
    );
    await Promise.all(
      matching.map(async ({ effect, controller }) => {
        const request = this.options.store
          .requestEffectCancellation(effect.effectId, this.now())
          .catch((error) => {
            this.options.onSupervisorError?.(effect.effectId, error);
          });
        controller.abort(reason);
        await request;
      }),
    );
  }

  async cancelSession(sessionId: string, reason: string): Promise<void> {
    const matching = [...this.active.values()].filter(
      ({ effect }) => effect.sessionId === sessionId,
    );
    await Promise.all(
      matching.map(async ({ effect, controller }) => {
        const request = this.options.store
          .requestEffectCancellation(effect.effectId, this.now())
          .catch((error) => {
            this.options.onSupervisorError?.(effect.effectId, error);
          });
        controller.abort(reason);
        await request;
      }),
    );
  }

  async recoverNonterminal(sessionId: string): Promise<StoredEffect[]> {
    const effects =
      await this.options.store.listNonterminalEffects(sessionId);
    const settled: StoredEffect[] = [];
    for (const effect of effects) {
      const state = effect.state === "requested" ? "canceled" : "unknown";
      const outcomeCategory =
        effect.state === "requested"
          ? "recovered_before_start"
          : "process_restarted";
      settled.push(
        await this.options.store.finishEffect({
          effectId: effect.effectId,
          state,
          finishedAt: Math.max(this.now(), effect.updatedAt),
          outcomeCategory,
        }),
      );
    }
    return settled;
  }

  async drain(): Promise<void> {
    while (this.tasks.size > 0) {
      await Promise.all(
        [...this.tasks.values()].map((launch) => launch.completed),
      );
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const sessionIds = new Set(
      [...this.active.values()].map(({ effect }) => effect.sessionId),
    );
    for (const sessionId of sessionIds) {
      await this.cancelSession(sessionId, "supervisor_disposed");
    }
    await this.drain();
  }

  private async execute(
    effect: StoredEffect,
    input: SessionEffectProposal,
    authority: EffectAuthority,
    signalStarted: () => void,
  ): Promise<void> {
    const runner = this.runners.get(effect.kind);
    if (!runner) {
      signalStarted();
      await this.settle(effect, "failed", "runner_unavailable");
      return;
    }
    if (hashSessionEffectProposal(input) !== effect.inputHash) {
      signalStarted();
      await this.settle(effect, "failed", "input_hash_mismatch");
      return;
    }
    if (
      runner.generationPolicy === "current" &&
      effect.generationId !== null &&
      effect.generationId !== authority.currentGenerationId()
    ) {
      this.options.onQuarantined?.(effect, "stale_before_start");
      signalStarted();
      await this.settle(effect, "canceled", "stale_generation");
      return;
    }
    if (effect.deadlineAt <= this.now()) {
      signalStarted();
      await this.settle(effect, "failed", "deadline_exceeded");
      return;
    }

    const controller = new AbortController();
    this.active.set(effect.effectId, { effect, controller });
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const running = await this.options.store.markEffectStarted(
        effect.effectId,
        this.now(),
      );
      this.active.set(effect.effectId, { effect: running, controller });
      const deadlineDelay = Math.max(0, effect.deadlineAt - this.now());
      deadlineTimer = setTimeout(
        () => controller.abort("effect_deadline"),
        Math.min(deadlineDelay, 2_147_483_647),
      );
      const runningPromise = runner.run(input, {
        effect: running,
        signal: controller.signal,
      });
      signalStarted();
      const result = await runningPromise;
      if (controller.signal.aborted) {
        await this.settle(running, "canceled", "effect_aborted");
        return;
      }
      if (
        runner.generationPolicy === "current" &&
        running.generationId !== null &&
        running.generationId !== authority.currentGenerationId()
      ) {
        this.options.onQuarantined?.(running, "late_result");
        await this.settle(running, "canceled", "late_result_quarantined");
        return;
      }
      await this.settle(
        running,
        "succeeded",
        result?.outcomeCategory ?? "completed",
        result?.resultRef,
      );
    } catch {
      signalStarted();
      const current = this.active.get(effect.effectId)?.effect ?? effect;
      await this.settle(
        current,
        controller.signal.aborted ? "canceled" : "failed",
        controller.signal.aborted ? "effect_aborted" : "runner_error",
      );
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      this.active.delete(effect.effectId);
    }
  }

  private async settle(
    effect: StoredEffect,
    state: "succeeded" | "failed" | "canceled" | "unknown",
    outcomeCategory: string,
    resultRef?: string,
  ): Promise<void> {
    try {
      const settled = await this.options.store.finishEffect({
        effectId: effect.effectId,
        state,
        finishedAt: Math.max(this.now(), effect.updatedAt),
        outcomeCategory,
        ...(resultRef ? { resultRef } : {}),
      });
      this.options.onSettled?.(settled);
    } catch (error) {
      this.options.onSupervisorError?.(effect.effectId, error);
    }
  }
}

export function hashSessionEffectProposal(
  input: SessionEffectProposal,
): string {
  return createHash("sha256")
    .update(canonicalSessionJson(input), "utf8")
    .digest("hex");
}
