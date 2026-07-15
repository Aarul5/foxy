const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { TranscriptStabilityNormalizer } = loadTs(
  "src/main/agent/voice/providers/stt/transcript-stability.ts",
);

{
  const normalizer = new TranscriptStabilityNormalizer();
  eq(
    normalizer.accept("partial", " hello   world\n").map((e) => e.type),
    ["partial"],
    "first hypothesis is normalized as a partial",
  );
  const grown = normalizer.accept("partial", "hello world today");
  eq(
    grown.map((e) => e.type),
    ["stable", "partial"],
    "repeated word prefix becomes stable before the new partial",
  );
  eq(grown[0].transcript, "hello world", "stable prefix preserves whole words");
  const churn = normalizer.accept("partial", "hello world tomorrow");
  ok(
    !churn.some((e) => e.type === "revision"),
    "partial churn after the stable prefix does not revise it",
  );
  const revised = normalizer.accept("partial", "yellow world tomorrow");
  eq(revised[0].type, "revision", "stable-prefix shrink emits explicit revision");
  ok(revised[0].revisesStablePrefix, "revision is machine-readable");
  const final = normalizer.accept("final", "yellow world tomorrow");
  eq(final.map((e) => e.type), ["final"], "exactly one final is emitted");
  eq(final[0].stability, 1, "final stability is authoritative");
  let duplicate;
  try {
    normalizer.accept("final", "duplicate");
  } catch (error) {
    duplicate = error;
  }
  eq(duplicate.category, "protocol", "post-final output is rejected as protocol error");
}

{
  const normalizer = new TranscriptStabilityNormalizer();
  let oversized;
  try {
    normalizer.accept("partial", "x".repeat(16_001));
  } catch (error) {
    oversized = error;
  }
  eq(oversized.category, "invalid-response", "oversized transcript fails closed");
}

report("transcript-stability");
