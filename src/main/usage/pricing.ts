/**
 * Model pricing lookup + tiered cost calculation.
 * Mirrors ccusage's packages/internal/src/pricing.ts logic.
 * Uses a bundled LiteLLM snapshot — no network calls at runtime.
 */

import type { UsageEntry } from "./types";

// ─── Types ────────────────────────────────────────────────────────────────────

interface ModelPricing {
  input: number; // $ per token
  output: number;
  cacheCreate: number;
  cacheRead: number;
  inputAbove200k?: number; // tiered pricing above 200k tokens
  outputAbove200k?: number;
  maxInput?: number;
}

// ─── Snapshot ─────────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PRICING_SNAPSHOT: Record<
  string,
  ModelPricing
> = require("./pricing-data.json");

/** Normalise a model ID for lookup: lowercase, strip trailing version suffixes. */
function normalise(id: string): string {
  return id.toLowerCase().trim();
}

/** Try all matching strategies, returning the first hit. */
export function getModelPricing(modelId: string): ModelPricing | null {
  const lower = normalise(modelId);

  // 1. Direct hit
  if (PRICING_SNAPSHOT[lower]) return PRICING_SNAPSHOT[lower];

  // 2. Strip anthropic/ prefix
  const stripped = lower.replace(/^anthropic\//, "");
  if (PRICING_SNAPSHOT[stripped]) return PRICING_SNAPSHOT[stripped];

  // 3. Try common prefixes
  for (const prefix of ["anthropic/", "claude-", "claude/"]) {
    const key = prefix + lower;
    if (PRICING_SNAPSHOT[key]) return PRICING_SNAPSHOT[key];
  }

  // 4. Substring fallback — find any key that contains the model ID or vice versa
  for (const [key, pricing] of Object.entries(PRICING_SNAPSHOT)) {
    if (key.includes(lower) || lower.includes(key)) return pricing;
  }

  return null;
}

// ─── Tiered cost calculation ──────────────────────────────────────────────────

const TIER_THRESHOLD = 200_000;

function tieredCost(
  tokens: number,
  basePrice: number,
  tieredPrice?: number,
): number {
  if (tokens <= 0) return 0;
  if (tieredPrice !== undefined && tokens > TIER_THRESHOLD) {
    return (
      Math.min(tokens, TIER_THRESHOLD) * basePrice +
      (tokens - TIER_THRESHOLD) * tieredPrice
    );
  }
  return tokens * basePrice;
}

/**
 * Calculate USD cost from token counts + model ID.
 * Falls back to 0 for unknown models (matches ccusage behaviour).
 */
export function calculateCost(entry: UsageEntry): number {
  // If the JSONL already has a costUSD field, prefer that (auto mode)
  if (entry.costUSD > 0) return entry.costUSD;

  const model = entry.model;
  if (!model) return 0;

  const pricing = getModelPricing(model);
  if (!pricing) return 0;

  const fastMultiplier = entry.speed === "fast" ? 6 : 1; // Haiku-fast is ~6× base cost

  const inputCost = tieredCost(
    entry.inputTokens,
    pricing.input,
    pricing.inputAbove200k,
  );
  const outputCost = tieredCost(
    entry.outputTokens,
    pricing.output,
    pricing.outputAbove200k,
  );
  const cacheCreateCost =
    entry.cacheCreationTokens * (pricing.cacheCreate ?? 0);
  const cacheReadCost = entry.cacheReadTokens * (pricing.cacheRead ?? 0);

  return (
    (inputCost + outputCost + cacheCreateCost + cacheReadCost) * fastMultiplier
  );
}

/** Return the max context window for a model (for context-% calculations). */
export function getContextWindow(modelId: string): number {
  const pricing = getModelPricing(modelId);
  return pricing?.maxInput ?? 200_000;
}
