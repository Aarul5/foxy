// Foxy Agent — LLM budget guards.
//
// Prevents a misbehaving loop from burning the Claude subscription. Clock is
// injected so the rolling-window logic is deterministically testable.

import { BudgetGuard, BudgetDecision, LlmUsage } from "./types";
import { Clock, SystemClock } from "../scheduler/clock";

/** Never blocks — the default when no budget is configured. */
export class NoopBudget implements BudgetGuard {
  check(): BudgetDecision {
    return { allowed: true };
  }
  record(): void {
    /* no-op */
  }
}

/**
 * Caps output tokens spent within a rolling time window. Once the window's
 * total reaches the cap, check() denies until enough time passes for older
 * entries to age out.
 */
export class WindowedTokenBudget implements BudgetGuard {
  private readonly clock: Clock;
  private entries: { at: number; tokens: number }[] = [];

  constructor(
    private readonly maxOutputTokens: number,
    private readonly windowMs: number,
    clock?: Clock,
  ) {
    this.clock = clock ?? new SystemClock();
  }

  check(): BudgetDecision {
    const spent = this.spentInWindow();
    if (spent >= this.maxOutputTokens) {
      return {
        allowed: false,
        reason: `LLM budget reached: ${spent}/${this.maxOutputTokens} output tokens in the last ${Math.round(this.windowMs / 60000)} min`,
      };
    }
    return { allowed: true };
  }

  record(usage: LlmUsage | undefined): void {
    const tokens = usage?.outputTokens ?? 0;
    if (tokens > 0) this.entries.push({ at: this.clock.now(), tokens });
  }

  private spentInWindow(): number {
    const cutoff = this.clock.now() - this.windowMs;
    this.entries = this.entries.filter((e) => e.at >= cutoff);
    return this.entries.reduce((sum, e) => sum + e.tokens, 0);
  }
}
