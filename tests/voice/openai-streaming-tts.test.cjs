const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  OpenAiStreamingTtsAdapter,
  OPENAI_STREAMING_TTS_PROVIDER_ID,
} = loadTs("src/main/agent/voice/providers/tts/cloud/openai-streaming-tts.ts");

const context = {
  traceId: "trace-cloud-tts",
  sessionId: "session-1",
  turnId: 9,
  generation: 2,
  turnStartedAtMs: 1,
};

function bodyFrom(chunks) {
  let index = 0;
  let cancelled = 0;
  return {
    getReader: () => ({
      read: async () => index < chunks.length
        ? { done: false, value: chunks[index++] }
        : { done: true, value: undefined },
      cancel: async () => { cancelled++; },
    }),
    cancel: async () => { cancelled++; },
    get cancelled() { return cancelled; },
  };
}

function makeAdapter(fetchImpl, overrides = {}) {
  return new OpenAiStreamingTtsAdapter({
    resolveProfile: () => ({
      profileId: "profile-tts",
      apiKey: "tts-secret-never-logged",
      validationStatus: "valid",
      endpoint: "https://gateway.example.test/base",
      configurationRevision: 3,
    }),
    hasAssistantTextConsent: () => true,
    fetchImpl,
    ...overrides,
  });
}

async function collect(iterable) {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values;
}

(async () => {
  let requestedUrl;
  let requested;
  const telemetry = [];
  const body = bodyFrom([
    new Uint8Array([0, 1, 2]),
    new Uint8Array([3, 4, 5]),
  ]);
  const adapter = makeAdapter(async (url, init) => {
    requestedUrl = url;
    requested = init;
    return { ok: true, status: 200, body };
  }, { onTelemetry: (event) => telemetry.push(event) });
  const events = await collect(adapter.synthesize({
    context,
    segmentId: "segment-9-0",
    text: "Only this sanitized sentence.",
    voiceId: "coral",
    speed: 1.2,
    style: "warm",
  }, new AbortController().signal));

  eq(adapter.capabilities.id, OPENAI_STREAMING_TTS_PROVIDER_ID, "adapter exposes stable cloud TTS ID");
  eq(requestedUrl, "https://gateway.example.test/v1/audio/speech", "approved profile origin is used with fixed speech path");
  ok(requested.headers.Authorization === "Bearer tts-secret-never-logged", "credential stays in main-process request header");
  const payload = JSON.parse(requested.body);
  eq(Object.keys(payload).sort(), ["input", "instructions", "model", "response_format", "voice"], "cloud payload contains only speech fields");
  eq(payload.input, "Only this sanitized sentence.", "only one sanitized segment is transmitted");
  eq(payload.model, "gpt-4o-mini-tts", "approved speech model is selected");
  eq(payload.response_format, "pcm", "low-latency raw PCM streaming is requested");
  ok(payload.instructions.includes("warm") && payload.instructions.includes("faster"), "bounded tone and speed become prosody metadata");
  eq(events.length, 2, "odd network fragments are reassembled into aligned PCM frames");
  ok(events.every((event) => event.data.byteLength % 2 === 0), "every emitted PCM16 frame is sample aligned");
  eq(events.at(-1).final, true, "last audio frame is terminal");
  eq(events.at(-1).usage.characters, payload.input.length, "numeric usage includes speakable character count");
  ok(!JSON.stringify(telemetry).includes(payload.input), "telemetry contains no assistant text");
  eq(body.cancelled, 1, "response reader is closed after completion");

  let deniedFetches = 0;
  const denied = makeAdapter(async () => { deniedFetches++; }, {
    hasAssistantTextConsent: () => false,
  });
  let deniedCategory;
  try { await collect(denied.synthesize({ context, segmentId: "s", text: "No upload.", voiceId: "coral" }, new AbortController().signal)); }
  catch (error) { deniedCategory = error.category; }
  eq(deniedCategory, "configuration", "assistant-text consent denial fails closed");
  eq(deniedFetches, 0, "consent denial performs no network request");

  let fallbackVoice;
  const voiceFallback = makeAdapter(async (_url, init) => {
    fallbackVoice = JSON.parse(init.body).voice;
    return { ok: true, status: 200, body: bodyFrom([new Uint8Array([0, 0])]) };
  });
  await collect(voiceFallback.synthesize({ context, segmentId: "s", text: "Voice.", voiceId: "removed-voice" }, new AbortController().signal));
  eq(fallbackVoice, "coral", "removed/unknown voice falls back to declared provider default");

  const unauthorized = makeAdapter(async () => ({ ok: false, status: 401, body: bodyFrom([]) }));
  let authCategory;
  try { await collect(unauthorized.synthesize({ context, segmentId: "s", text: "Auth.", voiceId: "coral" }, new AbortController().signal)); }
  catch (error) { authCategory = error.category; }
  eq(authCategory, "authentication", "HTTP authentication failure is typed");

  const brokenPcm = makeAdapter(async () => ({ ok: true, status: 200, body: bodyFrom([new Uint8Array([1])]) }));
  let pcmCategory;
  try { await collect(brokenPcm.synthesize({ context, segmentId: "s", text: "Broken.", voiceId: "coral" }, new AbortController().signal)); }
  catch (error) { pcmCategory = error.category; }
  eq(pcmCategory, "invalid-response", "mid-sample stream termination fails closed");

  let cancelledReader = 0;
  let rejectRead;
  const cancelAdapter = makeAdapter(async (_url, init) => ({
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: () => new Promise((_resolve, reject) => {
          rejectRead = reject;
          init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
        cancel: async () => { cancelledReader++; },
      }),
    },
  }));
  const controller = new AbortController();
  const pending = collect(cancelAdapter.synthesize({ context, segmentId: "s", text: "Cancel.", voiceId: "coral" }, controller.signal));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort("barge-in");
  let cancelCategory;
  try { await pending; } catch (error) { cancelCategory = error.category; }
  eq(cancelCategory, "cancelled", "abort rejects an active cloud speech stream");
  ok(cancelledReader >= 1 && typeof rejectRead === "function", "abort closes the response reader and discards late data");

  report("openai-streaming-tts");
})().catch((error) => { console.error(error); process.exit(1); });
