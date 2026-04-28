/**
 * Model pricing lookup + tiered cost calculation.
 * Mirrors ccusage's packages/internal/src/pricing.ts logic.
 * Data inlined from LiteLLM snapshot — no external file or network calls at runtime.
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

// ─── Snapshot (LiteLLM Claude pricing, inlined to avoid JSON copy-to-dist) ───

const PRICING_SNAPSHOT: Record<string, ModelPricing> = {
  "claude-3-haiku-20240307": {
    input: 2.5e-7,
    output: 1.25e-6,
    cacheCreate: 3.125e-7,
    cacheRead: 2.5e-8,
    maxInput: 200_000,
  },
  "claude-3-5-haiku-20241022": {
    input: 8e-7,
    output: 4e-6,
    cacheCreate: 1e-6,
    cacheRead: 8e-8,
    maxInput: 200_000,
  },
  "claude-haiku-4-5": {
    input: 1e-6,
    output: 5e-6,
    cacheCreate: 1.25e-6,
    cacheRead: 1e-7,
    maxInput: 200_000,
  },
  "claude-haiku-4-5-20251001": {
    input: 1e-6,
    output: 5e-6,
    cacheCreate: 1.25e-6,
    cacheRead: 1e-7,
    maxInput: 200_000,
  },
  "claude-3-opus-20240229": {
    input: 1.5e-5,
    output: 7.5e-5,
    cacheCreate: 1.875e-5,
    cacheRead: 1.5e-6,
    maxInput: 200_000,
  },
  "claude-3-5-sonnet-20240620": {
    input: 3e-6,
    output: 1.5e-5,
    cacheCreate: 3.75e-6,
    cacheRead: 3e-7,
    maxInput: 200_000,
  },
  "claude-3-5-sonnet-20241022": {
    input: 3e-6,
    output: 1.5e-5,
    cacheCreate: 3.75e-6,
    cacheRead: 3e-7,
    maxInput: 200_000,
  },
  "claude-3-7-sonnet-20250219": {
    input: 3e-6,
    output: 1.5e-5,
    cacheCreate: 3.75e-6,
    cacheRead: 3e-7,
    maxInput: 200_000,
  },
  "claude-sonnet-4-20250514": {
    input: 3e-6,
    output: 1.5e-5,
    cacheCreate: 3.75e-6,
    cacheRead: 3e-7,
    inputAbove200k: 6e-6,
    outputAbove200k: 2.25e-5,
    maxInput: 1_000_000,
  },
  "claude-sonnet-4-5-20250929": {
    input: 3e-6,
    output: 1.5e-5,
    cacheCreate: 3.75e-6,
    cacheRead: 3e-7,
    inputAbove200k: 6e-6,
    outputAbove200k: 2.25e-5,
    maxInput: 200_000,
  },
  "claude-sonnet-4-6": {
    input: 3e-6,
    output: 1.5e-5,
    cacheCreate: 3.75e-6,
    cacheRead: 3e-7,
    inputAbove200k: 6e-6,
    outputAbove200k: 2.25e-5,
    maxInput: 1_000_000,
  },
  "claude-opus-4-20250514": {
    input: 1.5e-5,
    output: 7.5e-5,
    cacheCreate: 1.875e-5,
    cacheRead: 1.5e-6,
    maxInput: 200_000,
  },
  "claude-opus-4-1-20250514": {
    input: 1.5e-5,
    output: 7.5e-5,
    cacheCreate: 1.875e-5,
    cacheRead: 1.5e-6,
    maxInput: 200_000,
  },
  "claude-opus-4-5-20251101": {
    input: 5e-6,
    output: 2.5e-5,
    cacheCreate: 6.25e-6,
    cacheRead: 5e-7,
    maxInput: 200_000,
  },
  "claude-opus-4-6": {
    input: 5e-6,
    output: 2.5e-5,
    cacheCreate: 6.25e-6,
    cacheRead: 5e-7,
    maxInput: 1_000_000,
  },
  "claude-opus-4-7": {
    input: 5e-6,
    output: 2.5e-5,
    cacheCreate: 6.25e-6,
    cacheRead: 5e-7,
    maxInput: 1_000_000,
  },
};

// ─── Lookup ───────────────────────────────────────────────────────────────────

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
