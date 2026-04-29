/**
 * 5-hour billing-block algorithm — faithful port of ccusage's _session-blocks.ts.
 * All functions are pure (no side-effects, no I/O).
 */

import type {
  UsageEntry,
  UsageBlock,
  BurnRate,
  BlockProjection,
} from "./types";

// ─── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_SESSION_DURATION_MS = 5 * 60 * 60 * 1000; // 5 hours

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Floor a timestamp to the UTC hour boundary (minutes/seconds/ms → 0). */
function floorToUTCHour(ts: number): number {
  const d = new Date(ts);
  d.setUTCMinutes(0, 0, 0);
  return d.getTime();
}

function sumTokens(entries: UsageEntry[]) {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheCreationTokens = 0;
  let cacheReadTokens = 0;
  let costUSD = 0;
  for (const e of entries) {
    inputTokens += e.inputTokens;
    outputTokens += e.outputTokens;
    cacheCreationTokens += e.cacheCreationTokens;
    cacheReadTokens += e.cacheReadTokens;
    costUSD += e.costUSD;
  }
  return {
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    costUSD,
  };
}

function uniqueModels(entries: UsageEntry[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const e of entries) {
    if (e.model && !seen.has(e.model)) {
      seen.add(e.model);
      result.push(e.model);
    }
  }
  return result;
}

function createBlock(
  startTime: number,
  entries: UsageEntry[],
  sessionDurationMs: number,
  now: number,
  limitResetTime: number | null,
  /** When a block is cut short by a limit-reset boundary, pass the reset
   *  time here so endTime (and therefore isActive) reflects the real cutoff
   *  rather than the theoretical startTime + 5h window. */
  forcedEndTime?: number,
): UsageBlock {
  const endTime = forcedEndTime ?? startTime + sessionDurationMs;
  const actualEndTime =
    entries.length > 0 ? entries[entries.length - 1].timestamp : null;
  const sums = sumTokens(entries);
  const totalTokens =
    sums.inputTokens +
    sums.outputTokens +
    sums.cacheCreationTokens +
    sums.cacheReadTokens;

  const isActive =
    actualEndTime !== null &&
    now - actualEndTime < sessionDurationMs &&
    now < endTime;

  // Propagate usage-limit reset time if any entry has it
  const blockLimitReset =
    limitResetTime && limitResetTime > startTime && limitResetTime <= endTime
      ? limitResetTime
      : null;

  return {
    id: new Date(startTime).toISOString(),
    startTime,
    endTime,
    actualEndTime,
    isActive,
    isGap: false,
    ...sums,
    totalTokens,
    models: uniqueModels(entries),
    entryCount: entries.length,
    usageLimitResetTime: blockLimitReset,
  };
}

function createGapBlock(
  afterTimestamp: number,
  beforeTimestamp: number,
  sessionDurationMs: number,
): UsageBlock | null {
  const gapStart = afterTimestamp + sessionDurationMs;
  if (gapStart >= beforeTimestamp) return null;
  return {
    id: `gap-${new Date(gapStart).toISOString()}`,
    startTime: gapStart,
    endTime: beforeTimestamp,
    actualEndTime: null,
    isActive: false,
    isGap: true,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    costUSD: 0,
    models: [],
    entryCount: 0,
    usageLimitResetTime: null,
  };
}

// ─── Core algorithm ───────────────────────────────────────────────────────────

/**
 * Partition a chronologically-sorted list of entries into 5-hour blocks.
 * Matches ccusage's identifySessionBlocks logic exactly.
 */
export function identifyBlocks(
  entries: UsageEntry[],
  limitResetTime: number | null = null,
  sessionDurationMs = DEFAULT_SESSION_DURATION_MS,
  now = Date.now(),
): UsageBlock[] {
  if (entries.length === 0) return [];

  // Ensure ascending order
  const sorted = [...entries].sort((a, b) => a.timestamp - b.timestamp);

  const blocks: UsageBlock[] = [];
  let blockStartTime = floorToUTCHour(sorted[0].timestamp);
  let blockEntries: UsageEntry[] = [];
  let lastEntry: UsageEntry | null = null;

  for (const entry of sorted) {
    if (lastEntry === null) {
      // First entry
      blockEntries.push(entry);
      lastEntry = entry;
      continue;
    }

    const timeSinceBlockStart = entry.timestamp - blockStartTime;
    const timeSinceLastEntry = entry.timestamp - lastEntry.timestamp;

    // Force a block boundary at limitResetTime: if this entry is the first one
    // AFTER the reset and the current block started BEFORE the reset, the block
    // must end at the reset point — not at startTime+5h. This prevents pre-reset
    // usage and post-reset usage being merged into a single block (which makes
    // the percentage appear > 100% and "stuck" after Anthropic resets).
    const crossesLimitReset =
      limitResetTime != null &&
      entry.timestamp >= limitResetTime &&
      blockStartTime < limitResetTime &&
      lastEntry.timestamp < limitResetTime;

    if (
      crossesLimitReset ||
      timeSinceBlockStart > sessionDurationMs ||
      timeSinceLastEntry > sessionDurationMs
    ) {
      // Close current block — if cut by limit reset, use that as the end time
      blocks.push(
        createBlock(
          blockStartTime,
          blockEntries,
          sessionDurationMs,
          now,
          limitResetTime,
          crossesLimitReset ? limitResetTime : undefined,
        ),
      );

      // Emit gap block if inactivity gap > session duration
      if (timeSinceLastEntry > sessionDurationMs) {
        const gap = createGapBlock(
          lastEntry.timestamp,
          entry.timestamp,
          sessionDurationMs,
        );
        if (gap) blocks.push(gap);
      }

      // Start new block — align to limitResetTime when splitting there
      blockStartTime = crossesLimitReset
        ? floorToUTCHour(limitResetTime!)
        : floorToUTCHour(entry.timestamp);
      blockEntries = [entry];
    } else {
      blockEntries.push(entry);
    }

    lastEntry = entry;
  }

  // Flush last block
  if (blockEntries.length > 0) {
    blocks.push(
      createBlock(
        blockStartTime,
        blockEntries,
        sessionDurationMs,
        now,
        limitResetTime,
      ),
    );
  }

  return blocks;
}

/** Return the currently-active block (isActive = true), or null. */
export function getActiveBlock(blocks: UsageBlock[]): UsageBlock | null {
  return blocks.find((b) => b.isActive && !b.isGap) ?? null;
}

/** Filter to recent blocks (default: last 3 days + any active). */
export function filterRecentBlocks(
  blocks: UsageBlock[],
  days = 3,
): UsageBlock[] {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return blocks.filter((b) => b.startTime >= cutoff || b.isActive);
}

// ─── Burn rate ────────────────────────────────────────────────────────────────

/**
 * Calculate burn rate for a block.
 * Returns null for gap blocks, single-entry blocks (zero duration), or empty blocks.
 */
export function calculateBurnRate(
  block: UsageBlock,
  entries: UsageEntry[],
): BurnRate | null {
  if (block.isGap || block.entryCount < 2) return null;

  const blockEntries = entries.filter(
    (e) => e.timestamp >= block.startTime && e.timestamp < block.endTime,
  );
  if (blockEntries.length < 2) return null;

  const sorted = [...blockEntries].sort((a, b) => a.timestamp - b.timestamp);
  const durationMs = sorted[sorted.length - 1].timestamp - sorted[0].timestamp;
  const durationMinutes = durationMs / 60_000;
  if (durationMinutes === 0) return null;

  const totalTokens =
    block.inputTokens +
    block.outputTokens +
    block.cacheCreationTokens +
    block.cacheReadTokens;

  return {
    tokensPerMinute: totalTokens / durationMinutes,
    costPerHour: (block.costUSD / durationMinutes) * 60,
    durationMinutes,
  };
}

// ─── Projection ───────────────────────────────────────────────────────────────

/**
 * Project total token use and cost by the end of the block's 5-hour window.
 * Returns null for inactive/gap blocks or when burnRate is unavailable.
 */
export function projectBlockUsage(
  block: UsageBlock,
  burnRate: BurnRate | null,
  now = Date.now(),
): BlockProjection | null {
  if (!block.isActive || block.isGap || !burnRate) return null;

  const remainingMs = Math.max(0, block.endTime - now);
  const remainingMinutes = remainingMs / 60_000;

  const additionalTokens = Math.round(
    burnRate.tokensPerMinute * remainingMinutes,
  );
  const additionalCost = (burnRate.costPerHour / 60) * remainingMinutes;

  return {
    projectedTotalTokens: block.totalTokens + additionalTokens,
    projectedTotalCost:
      Math.round((block.costUSD + additionalCost) * 100) / 100,
  };
}

// ─── Baseline ─────────────────────────────────────────────────────────────────

/**
 * Derive the auto-baseline: max totalTokens of any non-active, non-gap block.
 * If no prior blocks exist, returns a reasonable default (200k).
 * @deprecated Use deriveAutoBaselineCost for accurate percentage calculation.
 */
export function deriveAutoBaseline(blocks: UsageBlock[]): number {
  const priorBlocks = blocks.filter((b) => !b.isActive && !b.isGap);
  if (priorBlocks.length === 0) return 200_000;
  return Math.max(...priorBlocks.map((b) => b.totalTokens));
}

/**
 * Derive the cost-based auto-baseline: 75th-percentile costUSD of prior blocks.
 * Returns 0 when no prior cost data is available (caller should fall back or prompt user).
 *
 * Uses p75 instead of max to avoid anchoring on outlier heavy sessions — a single
 * abnormally expensive block can otherwise inflate the baseline 4-5× and make the
 * current-block percentage look artificially low.
 *
 * Note: Anthropic's internal "5-hour limit" uses proprietary usage weighting and
 * will never match our cost-based approximation exactly. Manual presets ($5/$10/$20)
 * are more reliable if you know your plan limit.
 */
export function deriveAutoBaselineCost(blocks: UsageBlock[]): number {
  const priorBlocks = blocks.filter(
    (b) => !b.isActive && !b.isGap && b.costUSD > 0,
  );
  if (priorBlocks.length === 0) return 0;
  const costs = priorBlocks.map((b) => b.costUSD).sort((a, b) => a - b);
  // 75th percentile: robust against the top-quartile outlier sessions
  const idx = Math.floor(costs.length * 0.75);
  return costs[Math.min(idx, costs.length - 1)];
}

// ─── ETA calculation ──────────────────────────────────────────────────────────

/**
 * Estimate when the active block will reach targetPercent of baseline.
 * Returns null if already past, no burn rate, or block inactive.
 */
export function etaToPercent(
  block: UsageBlock,
  burnRate: BurnRate | null,
  baseline: number,
  targetPercent: number,
  now = Date.now(),
): number | null {
  if (!block.isActive || !burnRate || burnRate.tokensPerMinute <= 0)
    return null;

  const targetTokens = baseline * (targetPercent / 100);
  const currentTokens = block.totalTokens;

  if (currentTokens >= targetTokens) return null; // already past

  const tokensNeeded = targetTokens - currentTokens;
  const minutesNeeded = tokensNeeded / burnRate.tokensPerMinute;
  const eta = now + minutesNeeded * 60_000;

  // Don't project beyond the block's end time
  if (eta >= block.endTime) return null;

  return eta;
}
