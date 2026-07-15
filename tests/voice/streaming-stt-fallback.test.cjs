const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { resolveStreamingSttWithBatchFallback } = loadTs(
  "src/main/agent/voice/audio/streaming-stt-fallback.ts",
);

(async () => {
  let fallbackCalls = 0;
  const primary = await resolveStreamingSttWithBatchFallback({
    streaming: Promise.resolve("stream final"),
    batchFallback: async () => {
      fallbackCalls++;
      return "batch final";
    },
  });
  eq(primary, { text: "stream final", source: "streaming" }, "streaming final wins");
  eq(fallbackCalls, 0, "successful streaming never assembles batch fallback");

  const failure = new Error("worker restarted");
  const fallback = await resolveStreamingSttWithBatchFallback({
    streaming: Promise.reject(failure),
    batchFallback: async (error) => {
      fallbackCalls++;
      ok(error === failure, "fallback receives the original failure without content logging");
      return "batch final";
    },
  });
  eq(fallback, { text: "batch final", source: "batch-fallback" }, "batch resolves failed stream");
  eq(fallbackCalls, 1, "batch fallback runs exactly once");

  let cancelledFallback = 0;
  let cancelled;
  try {
    await resolveStreamingSttWithBatchFallback({
      streaming: Promise.reject(Object.assign(new Error("cancelled"), { category: "cancelled" })),
      shouldFallback: (error) => error.category !== "cancelled",
      batchFallback: async () => {
        cancelledFallback++;
        return "must not run";
      },
    });
  } catch (error) {
    cancelled = error;
  }
  eq(cancelled.category, "cancelled", "cancellation propagates without fallback");
  eq(cancelledFallback, 0, "user cancellation never replays audio");

  let bothFailed;
  try {
    await resolveStreamingSttWithBatchFallback({
      streaming: Promise.reject(new Error("stream failed")),
      batchFallback: async () => {
        throw new Error("batch failed");
      },
    });
  } catch (error) {
    bothFailed = error;
  }
  eq(bothFailed.message, "batch failed", "fallback failure is terminal");

  report("streaming-stt-fallback");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
