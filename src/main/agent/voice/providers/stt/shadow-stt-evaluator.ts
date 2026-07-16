export interface ShadowSttMetric {
  primaryProviderId: string;
  shadowProviderId: string;
  primaryTokenCount: number;
  shadowTokenCount: number;
  normalizedEditDistance: number;
  outcome: "compared" | "shadow-failed" | "cancelled";
}

export interface ShadowSttEvaluation {
  internalModeEnabled: boolean;
  explicitConsent: boolean;
  primaryProviderId: string;
  shadowProviderId: string;
  primary: () => Promise<string>;
  shadow: () => Promise<string>;
  signal: AbortSignal;
  onMetric: (metric: ShadowSttMetric) => void;
}

/**
 * Internal quality evaluation only. The primary result is always authoritative;
 * transcript strings are reduced to numeric comparison data and never leave
 * this scope. Runtime wiring must supply two independently replayable, bounded
 * current-turn inputs and explicit cloud consent.
 */
export async function evaluateShadowStt(
  input: ShadowSttEvaluation,
): Promise<string> {
  const primary = input.primary();
  if (!input.internalModeEnabled || !input.explicitConsent) return primary;

  const shadow = input.shadow();
  const result = await primary;
  void shadow.then(
    (shadowResult) => {
      if (input.signal.aborted) {
        input.onMetric(baseMetric(input, "cancelled"));
        return;
      }
      const primaryTokens = tokens(result);
      const shadowTokens = tokens(shadowResult);
      input.onMetric({
        ...baseMetric(input, "compared"),
        primaryTokenCount: primaryTokens.length,
        shadowTokenCount: shadowTokens.length,
        normalizedEditDistance: normalizedDistance(primaryTokens, shadowTokens),
      });
    },
    () => input.onMetric(baseMetric(input, input.signal.aborted ? "cancelled" : "shadow-failed")),
  );
  return result;
}

function baseMetric(
  input: ShadowSttEvaluation,
  outcome: ShadowSttMetric["outcome"],
): ShadowSttMetric {
  return {
    primaryProviderId: input.primaryProviderId,
    shadowProviderId: input.shadowProviderId,
    primaryTokenCount: 0,
    shadowTokenCount: 0,
    normalizedEditDistance: 0,
    outcome,
  };
}

function tokens(value: string): string[] {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}'-]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2_000);
}

function normalizedDistance(left: string[], right: string[]): number {
  if (!left.length && !right.length) return 0;
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    for (let column = 1; column <= right.length; column++) {
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    }
    for (let column = 0; column < current.length; column++) previous[column] = current[column];
  }
  return Math.min(1, previous[right.length] / Math.max(left.length, right.length));
}
