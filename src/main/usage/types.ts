/** Internal types for the ccusage-compatible usage tracking subsystem. */

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

/** A parsed, enriched JSONL entry — ready for block/aggregation logic. */
export interface UsageEntry extends TokenCounts {
  timestamp: number; // unix ms
  model: string | null;
  costUSD: number; // 0 when not available
  speed: "standard" | "fast" | undefined;
  isApiErrorMessage: boolean;
  toolCalls: string[]; // tool names from message.content[].type==="tool_use"
  _dedupHash: string | null; // messageId:requestId, null = not dedupable
  _projectKey: string; // directory name under ~/.claude/projects/
  _sessionKey: string; // parent folder of the JSONL file
  _filePath: string;
}

export interface UsageBlock extends TokenCounts {
  id: string; // startTime ISO string (floored to UTC hour)
  startTime: number; // unix ms
  endTime: number; // startTime + sessionDuration
  actualEndTime: number | null; // timestamp of last entry in block
  isActive: boolean;
  isGap: boolean;
  totalTokens: number; // sum of all four token types
  costUSD: number;
  models: string[]; // unique, ordered
  entryCount: number;
  usageLimitResetTime: number | null; // from isApiErrorMessage row
}

export interface BurnRate {
  tokensPerMinute: number;
  costPerHour: number;
  durationMinutes: number;
}

export interface BlockProjection {
  projectedTotalTokens: number;
  projectedTotalCost: number;
}

export interface ProjectBreakdown extends TokenCounts {
  projectKey: string;
  projectName: string;
  totalTokens: number;
  costUSD: number;
}

export interface ModelBreakdown extends TokenCounts {
  model: string;
  displayName: string;
  totalTokens: number;
  costUSD: number;
}

export interface ToolBreakdown {
  toolName: string;
  callCount: number;
}

export interface TimelinePoint extends TokenCounts {
  date: string; // YYYY-MM-DD
  totalTokens: number;
  costUSD: number;
}

export interface AggregatedBreakdown {
  projects: ProjectBreakdown[];
  models: ModelBreakdown[];
  tools: ToolBreakdown[];
  cacheEffectiveness: number; // 0–1: cacheRead / (cacheRead + input)
  timeline: TimelinePoint[]; // last 14 days, ascending
  totals: TokenCounts & { totalTokens: number; costUSD: number };
}

export interface UsageState {
  currentBlock: UsageBlock | null;
  currentPercent: number; // 0–100+, cost-based: block.costUSD / baselineCostUSD
  blockResetAt: number | null; // unix ms when block ends
  baselineCostUSD: number; // USD cost that equals 100% (auto or manual)
  burnRate: BurnRate | null;
  projection: BlockProjection | null;
  etaTo90: number | null; // unix ms when 90% will be hit (null = no estimate)
  blocks: UsageBlock[]; // all recent blocks, newest first
  breakdown: AggregatedBreakdown;
  usageLimitResetTime: number | null; // from isApiErrorMessage
  lastRefreshed: number; // unix ms
  claudePathsFound: string[];
  worryMode: boolean; // currentPercent >= 90
  /** Raw model string (e.g. "claude-sonnet-4-6") from the most recent JSONL
   *  entry in the active block, non-null only while a session is Working/Waiting.
   *  The renderer formats this for display. null = no active session. */
  activeModel: string | null;
  /** Mirror of UsagePersistenceData.showUsage — lets the renderer gate the
   *  LED meter + percentage without needing a separate IPC channel. The model
   *  label is shown independently of this flag. */
  showUsage: boolean;
  /** Mirror of UsagePersistenceData.showModelInfo — gates the model name label. */
  showModelInfo: boolean;
}

export interface UsagePersistenceData {
  /** Whether to show the LED usage meter and model label in the notch overlay. */
  showUsage: boolean;
  /** Whether to show the active model name in the notch overlay. */
  showModelInfo: boolean;
  /** "auto" = calibrate from max cost of prior blocks; number = USD budget per 5-hour block */
  baselineMode: "auto" | number;
  pollingEnabled: boolean;
  pollingIntervalActive: number; // seconds (default 30)
  pollingIntervalIdle: number; // seconds (default 120)
  quietHours: { enabled: boolean; from: string; to: string } | null; // "HH:MM" strings
  snoozeUntil: number | null; // unix ms
  firedThresholds: Record<string, Array<"50" | "75" | "90" | "predictive">>; // blockId → already-fired alerts
  highestObservedBlock: number; // tokens — legacy, kept for compat
  highestObservedBlockCost: number; // USD — cost-based auto-baseline calibration
  lastUsageLimitMessage: { resetTime: number; seenAt: number } | null;
}

export interface FileReadState {
  path: string;
  byteOffset: number;
  earliestTimestamp: number; // for sort-order dedup precedence
}
