import type { AudioFrame } from "../types";

export interface SafeSegmentFallbackOptions {
  primary: () => AsyncIterable<AudioFrame>;
  fallback: () => AsyncIterable<AudioFrame>;
  allowFallback: boolean;
  signal: AbortSignal;
  onFallback?: (reason: unknown) => void;
}

/**
 * Conservatively treats the first emitted provider frame as the audible
 * commitment boundary. This is stricter than waiting for renderer playback:
 * it may decline a safe fallback while a frame is only queued, but can never
 * repeat speech that might already have become audible.
 */
export async function* synthesizeWithSafeSegmentFallback(
  options: SafeSegmentFallbackOptions,
): AsyncIterable<AudioFrame> {
  let committed = false;
  try {
    for await (const frame of options.primary()) {
      if (options.signal.aborted) return;
      committed = true;
      yield frame;
    }
  } catch (error) {
    if (options.signal.aborted || committed || !options.allowFallback) throw error;
    options.onFallback?.(error);
    for await (const frame of options.fallback()) {
      if (options.signal.aborted) return;
      yield frame;
    }
  }
}
