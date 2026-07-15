const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { LocalWhisperStreamingAdapter } = loadTs(
  "src/main/agent/voice/providers/stt/local-whisper-streaming.ts",
);

const context = {
  traceId: "streaming-trace-0001",
  sessionId: "voice-local",
  turnId: 7,
  generation: 2,
  turnStartedAtMs: 10,
};
const frame = (sequence) => ({
  sequence,
  timestampMs: sequence * 20,
  durationMs: 20,
  sampleRate: 16_000,
  channels: 1,
  encoding: "pcm_f32le",
  data: new Uint8Array(1_280),
});
async function* frames(count = 3) {
  for (let i = 0; i < count; i++) yield frame(i);
}
async function collect(iterable) {
  const output = [];
  for await (const value of iterable) output.push(value);
  return output;
}

function backendWith(resultsBeforeEndpoint, resultsAfterEndpoint) {
  let warm = false;
  let pushes = 0;
  let endpoints = 0;
  let cancels = 0;
  let restartCalls = 0;
  let disposeCalls = 0;
  return {
    get stats() {
      return { pushes, endpoints, cancels, restartCalls, disposeCalls };
    },
    isWarm: () => warm,
    warmup: async () => {
      warm = true;
    },
    checkHealth: async () => {},
    restart: async () => {
      restartCalls++;
      warm = true;
    },
    dispose: () => {
      disposeCalls++;
      warm = false;
    },
    startTurn: async () => {
      let release;
      const ended = new Promise((resolve) => (release = resolve));
      return {
        push: async () => {
          pushes++;
        },
        endpoint: async () => {
          endpoints++;
          release();
        },
        cancel: async () => {
          cancels++;
          release();
        },
        events: (async function* () {
          for (const value of resultsBeforeEndpoint) yield value;
          await ended;
          for (const value of resultsAfterEndpoint) yield value;
        })(),
      };
    },
  };
}

(async () => {
  let now = 100;
  const telemetry = [];
  const backend = backendWith(
    [
      { type: "result", kind: "partial", turnId: 7, generation: 2, sequence: 0, text: "hello world" },
      { type: "result", kind: "partial", turnId: 7, generation: 2, sequence: 1, text: "hello world today" },
    ],
    [{ type: "result", kind: "final", turnId: 7, generation: 2, sequence: 2, text: "hello world today" }],
  );
  const provider = new LocalWhisperStreamingAdapter(backend, {
    now: () => (now += 5),
    onTelemetry: (event) => telemetry.push(event),
  });
  const cold = await provider.checkHealth(context, new AbortController().signal);
  eq(cold.state, "degraded", "cold health check does not load the model");
  await Promise.all([provider.warmup(), provider.warmup()]);
  eq(provider.getRuntimeState(), "warm", "warm-up is coalesced and stateful");
  const output = await collect(
    provider.start({ context, language: "en-US", frames: frames() }, new AbortController().signal),
  );
  eq(
    output.map((event) => event.type),
    ["partial", "stable", "partial", "final"],
    "local stream emits partial/stable/final before and after endpoint",
  );
  eq(output.filter((event) => event.type === "final").length, 1, "one final escapes");
  eq(output.at(-1).usage.audioInputMs, 60, "final records bounded input duration");
  eq(backend.stats.pushes, 3, "all live frames reach worker");
  eq(backend.stats.endpoints, 1, "worker receives exactly one endpoint");
  eq(telemetry[0].outcome, "success", "stream success is observable");
  ok(!JSON.stringify(telemetry[0]).includes("hello"), "telemetry excludes transcript content");

  const protocolBackend = backendWith(
    [
      { type: "result", kind: "partial", turnId: 7, generation: 2, sequence: 1, text: "one" },
      { type: "result", kind: "partial", turnId: 7, generation: 2, sequence: 1, text: "two" },
    ],
    [],
  );
  const protocolProvider = new LocalWhisperStreamingAdapter(protocolBackend);
  let protocolError;
  try {
    await collect(protocolProvider.start({ context, frames: frames(1) }, new AbortController().signal));
  } catch (error) {
    protocolError = error;
  }
  eq(protocolError.category, "protocol", "duplicate worker result sequence fails closed");

  const cancelBackend = backendWith(
    [{ type: "result", kind: "partial", turnId: 7, generation: 2, sequence: 0, text: "waiting" }],
    [],
  );
  const cancelProvider = new LocalWhisperStreamingAdapter(cancelBackend);
  const abort = new AbortController();
  const iterator = cancelProvider
    .start({ context, frames: (async function* () { yield frame(0); await new Promise(() => {}); })() }, abort.signal)
    [Symbol.asyncIterator]();
  eq((await iterator.next()).value.type, "partial", "partial arrives before endpoint latency");
  abort.abort("barge-in");
  let cancelError;
  try {
    await iterator.next();
  } catch (error) {
    cancelError = error;
  }
  eq(cancelError.category, "cancelled", "barge-in returns typed cancellation");
  ok(cancelBackend.stats.cancels >= 1, "barge-in cancels the worker turn");

  await provider.restart();
  eq(backend.stats.restartCalls, 1, "supervisor restart is exposed");
  provider.dispose();
  eq(backend.stats.disposeCalls, 1, "dispose releases persistent worker");

  report("local-streaming-stt");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
