export type SttResolutionSource = "streaming" | "batch-fallback";

export interface SttResolution {
  text: string;
  source: SttResolutionSource;
}

export interface StreamingSttFallbackOptions {
  streaming: Promise<string>;
  batchFallback: (streamingError: unknown) => Promise<string>;
  shouldFallback?: (streamingError: unknown) => boolean;
}

/**
 * Resolves exactly one transcript. The batch path is invoked at most once and
 * only after streaming failed before producing its final result.
 */
export async function resolveStreamingSttWithBatchFallback(
  options: StreamingSttFallbackOptions,
): Promise<SttResolution> {
  try {
    return { text: await options.streaming, source: "streaming" };
  } catch (error) {
    if (options.shouldFallback && !options.shouldFallback(error)) throw error;
    return {
      text: await options.batchFallback(error),
      source: "batch-fallback",
    };
  }
}
