/**
 * Aggregation logic: rolls up UsageEntry[] into the breakdown dimensions
 * shown in the detail panel (per-project, per-model, per-tool, cache, timeline).
 */

import type {
  UsageEntry,
  AggregatedBreakdown,
  ProjectBreakdown,
  ModelBreakdown,
  ToolBreakdown,
  TimelinePoint,
  TokenCounts,
} from "./types";
import { calculateCost } from "./pricing";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function emptyTokenCounts(): TokenCounts & {
  totalTokens: number;
  costUSD: number;
} {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    costUSD: 0,
  };
}

function addEntry(
  acc: TokenCounts & { totalTokens: number; costUSD: number },
  entry: UsageEntry,
): void {
  acc.inputTokens += entry.inputTokens;
  acc.outputTokens += entry.outputTokens;
  acc.cacheCreationTokens += entry.cacheCreationTokens;
  acc.cacheReadTokens += entry.cacheReadTokens;
  acc.totalTokens +=
    entry.inputTokens +
    entry.outputTokens +
    entry.cacheCreationTokens +
    entry.cacheReadTokens;
  acc.costUSD += entry.costUSD > 0 ? entry.costUSD : calculateCost(entry);
}

/** Convert a project directory key (e.g. "-Users-foo-bar") to a display name. */
function formatProjectName(key: string): string {
  // Strip leading dash, split on dashes, drop common noise words
  const parts = key.replace(/^-/, "").split("-").filter(Boolean);
  const noise = new Set([
    "Users",
    "home",
    "Dev",
    "Development",
    "src",
    "projects",
  ]);
  const meaningful = parts.filter((p) => !noise.has(p));
  // Return last 2 meaningful segments joined with "/"
  return meaningful.slice(-2).join("/") || key;
}

/** Convert a model ID to a friendly display name. */
function formatModelName(id: string): string {
  if (id === "<synthetic>") return "Synthetic";
  const m = id
    .toLowerCase()
    .match(/claude[- ](opus|sonnet|haiku)[- ](\d+)[- ]?(\d*)/);
  if (m) {
    const [, family, major, minor] = m;
    const ver = minor ? `${major}.${minor}` : major;
    return `Claude ${family.charAt(0).toUpperCase() + family.slice(1)} ${ver}`;
  }
  return id;
}

/** Format a unix-ms timestamp as YYYY-MM-DD (local time). */
function toDateKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${mo}-${day}`;
}

// ─── Per-project ──────────────────────────────────────────────────────────────

function aggregateByProject(entries: UsageEntry[]): ProjectBreakdown[] {
  const map = new Map<string, ReturnType<typeof emptyTokenCounts>>();

  for (const entry of entries) {
    let acc = map.get(entry._projectKey);
    if (!acc) {
      acc = emptyTokenCounts();
      map.set(entry._projectKey, acc);
    }
    addEntry(acc, entry);
  }

  return [...map.entries()]
    .map(([key, counts]) => ({
      projectKey: key,
      projectName: formatProjectName(key),
      ...counts,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}

// ─── Per-model ────────────────────────────────────────────────────────────────

function aggregateByModel(entries: UsageEntry[]): ModelBreakdown[] {
  const map = new Map<string, ReturnType<typeof emptyTokenCounts>>();

  for (const entry of entries) {
    const model = entry.model ?? "<unknown>";
    if (model === "<synthetic>") continue; // skip synthetic like ccusage does

    let acc = map.get(model);
    if (!acc) {
      acc = emptyTokenCounts();
      map.set(model, acc);
    }
    addEntry(acc, entry);
  }

  return [...map.entries()]
    .map(([model, counts]) => ({
      model,
      displayName: formatModelName(model),
      ...counts,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}

// ─── Per-tool ─────────────────────────────────────────────────────────────────

function aggregateByTool(entries: UsageEntry[]): ToolBreakdown[] {
  const map = new Map<string, number>();

  for (const entry of entries) {
    for (const toolName of entry.toolCalls) {
      map.set(toolName, (map.get(toolName) ?? 0) + 1);
    }
  }

  return [...map.entries()]
    .map(([toolName, callCount]) => ({ toolName, callCount }))
    .sort((a, b) => b.callCount - a.callCount);
}

// ─── Cache effectiveness ──────────────────────────────────────────────────────

function computeCacheEffectiveness(entries: UsageEntry[]): number {
  let cacheRead = 0;
  let input = 0;
  for (const e of entries) {
    cacheRead += e.cacheReadTokens;
    input += e.inputTokens;
  }
  const denom = cacheRead + input;
  return denom > 0 ? cacheRead / denom : 0;
}

// ─── Timeline (last 14 days) ──────────────────────────────────────────────────

function aggregateTimeline(entries: UsageEntry[], days = 14): TimelinePoint[] {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const map = new Map<string, ReturnType<typeof emptyTokenCounts>>();

  for (const entry of entries) {
    if (entry.timestamp < cutoff) continue;
    const dateKey = toDateKey(entry.timestamp);
    let acc = map.get(dateKey);
    if (!acc) {
      acc = emptyTokenCounts();
      map.set(dateKey, acc);
    }
    addEntry(acc, entry);
  }

  return [...map.entries()]
    .map(([date, counts]) => ({ date, ...counts }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

// ─── Totals ───────────────────────────────────────────────────────────────────

function computeTotals(entries: UsageEntry[]) {
  const acc = emptyTokenCounts();
  for (const entry of entries) addEntry(acc, entry);
  return acc;
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function buildBreakdown(entries: UsageEntry[]): AggregatedBreakdown {
  return {
    projects: aggregateByProject(entries),
    models: aggregateByModel(entries),
    tools: aggregateByTool(entries),
    cacheEffectiveness: computeCacheEffectiveness(entries),
    timeline: aggregateTimeline(entries),
    totals: computeTotals(entries),
  };
}

/**
 * Build a breakdown scoped to a single active block's time window.
 * Used for the "current block" tab in the detail panel.
 */
export function buildBlockBreakdown(
  entries: UsageEntry[],
  blockStartTime: number,
  blockEndTime: number,
): AggregatedBreakdown {
  const blockEntries = entries.filter(
    (e) => e.timestamp >= blockStartTime && e.timestamp < blockEndTime,
  );
  return buildBreakdown(blockEntries);
}
