const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { synthesizeWithSafeSegmentFallback } = loadTs(
  "src/main/agent/voice/providers/tts/safe-segment-fallback.ts",
);

const context = { traceId: "t", sessionId: "s", turnId: 1, generation: 1, turnStartedAtMs: 0 };
const frame = (source, sequence = 0, final = true) => ({
  type: "audio", context, segmentId: "segment-1", sequence,
  timestampMs: 0, durationMs: 20, sampleRate: 24000, channels: 1,
  encoding: source === "cloud" ? "pcm_s16le" : "wav",
  data: new Uint8Array([1, 2]), final, source,
});
async function collect(iterable) { const out = []; for await (const value of iterable) out.push(value); return out; }

(async () => {
  let fallbackRuns = 0;
  const beforeOutput = await collect(synthesizeWithSafeSegmentFallback({
    primary: () => (async function* () { throw Object.assign(new Error("offline"), { category: "network" }); })(),
    fallback: () => (async function* () { fallbackRuns++; yield frame("local"); })(),
    allowFallback: true,
    signal: new AbortController().signal,
  }));
  eq(beforeOutput.map((value) => value.source), ["local"], "pre-output cloud failure falls back for whole segment");
  eq(fallbackRuns, 1, "fallback runs exactly once");

  const afterOutput = synthesizeWithSafeSegmentFallback({
    primary: () => (async function* () { yield frame("cloud", 0, false); throw new Error("disconnect"); })(),
    fallback: () => (async function* () { fallbackRuns++; yield frame("local"); })(),
    allowFallback: true,
    signal: new AbortController().signal,
  });
  const heard = [];
  let afterError = false;
  try { for await (const value of afterOutput) heard.push(value.source); } catch { afterError = true; }
  eq(heard, ["cloud"], "post-commit failure never repeats segment locally");
  ok(afterError, "post-commit failure surfaces instead of replaying speech");
  eq(fallbackRuns, 1, "fallback remains unused after first cloud frame");

  let deniedError = false;
  try {
    await collect(synthesizeWithSafeSegmentFallback({
      primary: () => (async function* () { throw new Error("offline"); })(),
      fallback: () => (async function* () { fallbackRuns++; yield frame("local"); })(),
      allowFallback: false,
      signal: new AbortController().signal,
    }));
  } catch { deniedError = true; }
  ok(deniedError, "disabled local fallback preserves provider failure");
  eq(fallbackRuns, 1, "policy denial does not invoke fallback provider");

  report("safe-segment-fallback");
})().catch((error) => { console.error(error); process.exit(1); });
