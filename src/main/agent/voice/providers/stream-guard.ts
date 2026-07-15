import type { VoiceTurnContext } from "../../../../shared/voice-orchestration";
import {
  asVoiceProviderError,
  cancelledProviderError,
  VoiceProviderError,
} from "./errors";
import type {
  SequencedProviderOutput,
  VoiceProviderCapabilities,
  VoiceProviderTelemetry,
  VoiceProviderUsage,
} from "./types";

export interface ProviderStreamGuardOptions<
  T extends SequencedProviderOutput,
> {
  capabilities: VoiceProviderCapabilities;
  context: VoiceTurnContext;
  signal: AbortSignal;
  source: AsyncIterable<T>;
  operation: "stt" | "tts";
  isFinal: (output: T) => boolean;
  getErrorCategory?: (output: T) => string | undefined;
  now?: () => number;
  onTelemetry?: (telemetry: VoiceProviderTelemetry) => void;
}

function sameTurn(a: VoiceTurnContext, b: VoiceTurnContext): boolean {
  return (
    a.traceId === b.traceId &&
    a.sessionId === b.sessionId &&
    a.turnId === b.turnId &&
    a.generation === b.generation
  );
}

async function nextOrAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
  providerId: string,
  kind: "stt" | "tts",
): Promise<IteratorResult<T>> {
  if (signal.aborted) throw cancelledProviderError(providerId, kind);
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(cancelledProviderError(providerId, kind));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
      (result) => {
        cleanup();
        resolve(result);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Normalizes ordering, finalization, cancellation, and stale-context handling
 * at the provider boundary. No content is copied into telemetry.
 */
export async function* guardProviderStream<
  T extends SequencedProviderOutput,
>(options: ProviderStreamGuardOptions<T>): AsyncIterable<T> {
  const now = options.now ?? Date.now;
  const startedAtMs = now();
  const iterator = options.source[Symbol.asyncIterator]();
  let firstOutputMs: number | undefined;
  let outputCount = 0;
  let lateOutputCount = 0;
  let lastSequence = -1;
  let usage: VoiceProviderUsage | undefined;
  let telemetrySent = false;
  let finalOutputCategory: string | undefined;
  let finalOutputSeen = false;
  let sourceClosed = false;

  const emitTelemetry = (
    outcome: "success" | "cancelled" | "error",
    errorCategory?: string,
  ) => {
    if (telemetrySent) return;
    telemetrySent = true;
    options.onTelemetry?.({
      providerId: options.capabilities.id,
      kind: options.capabilities.kind,
      locality: options.capabilities.locality,
      operation: options.operation,
      outcome,
      traceId: options.context.traceId,
      sessionId: options.context.sessionId,
      turnId: options.context.turnId,
      generation: options.context.generation,
      elapsedMs: Math.max(0, now() - startedAtMs),
      firstOutputMs,
      outputCount,
      lateOutputCount,
      errorCategory,
      usage,
    });
  };

  const closeSource = async () => {
    if (sourceClosed) return;
    sourceClosed = true;
    try {
      await iterator.return?.();
    } catch {
      // Closing is best effort; the already-selected terminal outcome wins.
    }
  };

  try {
    while (true) {
      const result = await nextOrAbort(
        iterator,
        options.signal,
        options.capabilities.id,
        options.operation,
      );
      if (result.done) {
        throw new VoiceProviderError({
          providerId: options.capabilities.id,
          kind: options.operation,
          category: "invalid-response",
          message: `${options.operation.toUpperCase()} stream ended without a final output`,
        });
      }
      const output = result.value;
      if (!sameTurn(output.context, options.context)) {
        lateOutputCount++;
        continue;
      }
      if (
        !Number.isSafeInteger(output.sequence) ||
        output.sequence <= lastSequence
      ) {
        throw new VoiceProviderError({
          providerId: options.capabilities.id,
          kind: options.operation,
          category: "protocol",
          message: `${options.operation.toUpperCase()} output sequence is not strictly increasing`,
        });
      }
      lastSequence = output.sequence;
      outputCount++;
      if (firstOutputMs === undefined)
        firstOutputMs = Math.max(0, now() - startedAtMs);
      if (output.usage) usage = { ...usage, ...output.usage };
      finalOutputSeen = options.isFinal(output);
      finalOutputCategory = finalOutputSeen
        ? options.getErrorCategory?.(output)
        : undefined;
      yield output;
      if (finalOutputSeen) {
        emitTelemetry(
          finalOutputCategory ? "error" : "success",
          finalOutputCategory,
        );
        return;
      }
    }
  } catch (error) {
    const normalized = asVoiceProviderError(
      error,
      options.capabilities.id,
      options.operation,
    );
    emitTelemetry(
      normalized.category === "cancelled" ? "cancelled" : "error",
      normalized.category,
    );
    throw normalized;
  } finally {
    await closeSource();
    // A consumer may stop immediately after receiving the terminal output,
    // before execution resumes after `yield`; preserve that terminal outcome.
    if (!telemetrySent && finalOutputSeen) {
      emitTelemetry(
        finalOutputCategory ? "error" : "success",
        finalOutputCategory,
      );
    } else if (!telemetrySent) {
      emitTelemetry("cancelled", "cancelled");
    }
  }
}
