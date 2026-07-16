const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  GeminiStreamingTtsAdapter,
  GEMINI_STREAMING_TTS_PROVIDER_ID,
  GEMINI_STREAMING_TTS_MODEL,
  validateGeminiTtsCredential,
} = loadTs(
  "src/main/agent/voice/providers/tts/cloud/gemini-streaming-tts.ts",
);

const context = {
  traceId: "trace-gemini-tts",
  sessionId: "session-1",
  turnId: 10,
  generation: 3,
  turnStartedAtMs: 1,
};

function streamBody(chunks) {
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

function sseAudio(bytes, mimeType = "audio/L16;codec=pcm;rate=24000") {
  return `data: ${JSON.stringify({
    candidates: [{
      content: {
        parts: [{ inlineData: { mimeType, data: Buffer.from(bytes).toString("base64") } }],
      },
    }],
  })}\n\n`;
}

function encodedChunks(text, offsets = []) {
  const encoded = new TextEncoder().encode(text);
  if (!offsets.length) return [encoded];
  const result = [];
  let previous = 0;
  for (const offset of offsets) {
    result.push(encoded.slice(previous, offset));
    previous = offset;
  }
  result.push(encoded.slice(previous));
  return result.filter((chunk) => chunk.byteLength);
}

function makeAdapter(fetchImpl, overrides = {}) {
  return new GeminiStreamingTtsAdapter({
    resolveProfile: () => ({
      profileId: "gemini-tts-profile",
      apiKey: "gemini-secret-never-logged",
      validationStatus: "valid",
      endpoint: "https://gateway.example.test/base",
      configurationRevision: 4,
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
  const sse = sseAudio([0, 1, 2]) + sseAudio([3, 4, 5]) + "data: [DONE]\n\n";
  const body = streamBody(encodedChunks(sse, [7, 53, 121]));
  const adapter = makeAdapter(async (url, init) => {
    requestedUrl = url;
    requested = init;
    return { ok: true, status: 200, body };
  }, { onTelemetry: (event) => telemetry.push(event) });
  const frames = await collect(adapter.synthesize({
    context,
    segmentId: "segment-10-0",
    text: "[warmly] Only this <safe> sentence.",
    voiceId: "Aoede",
    speed: 1.2,
    style: "warm",
  }, new AbortController().signal));

  eq(adapter.capabilities.id, GEMINI_STREAMING_TTS_PROVIDER_ID, "adapter exposes stable Gemini TTS ID");
  eq(adapter.capabilities.sampleRates, [24000], "Gemini output declares the documented PCM sample rate");
  eq(adapter.capabilities.voices.find((voice) => voice.id === "Sulafat").styles, ["Warm"], "voice catalog exposes Google's documented voice traits");
  eq(
    requestedUrl,
    `https://gateway.example.test/v1beta/models/${GEMINI_STREAMING_TTS_MODEL}:streamGenerateContent?alt=sse`,
    "approved profile origin is used with the fixed streaming model path",
  );
  eq(requested.headers["x-goog-api-key"], "gemini-secret-never-logged", "API key stays in the main-process Google header");
  ok(!requestedUrl.includes("gemini-secret"), "API key is never placed in the URL");
  const payload = JSON.parse(requested.body);
  eq(payload.generationConfig.responseModalities, ["AUDIO"], "request asks only for audio output");
  eq(payload.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Aoede", "selected Gemini voice is sent");
  const prompt = payload.contents[0].parts[0].text;
  ok(prompt.includes("warm") && prompt.includes("faster"), "bounded style and speed are included in the speech direction");
  ok(prompt.includes("[warmly] Only this &lt;safe&gt; sentence."), "audio tags survive while transcript delimiters are escaped");
  ok(prompt.includes("# AUDIO PROFILE: Foxy"), "prompt gives the virtual voice a stable identity");
  ok(prompt.includes("## THE SCENE") && prompt.includes("### DIRECTOR'S NOTES"), "prompt follows Google's scene and director-notes structure");
  ok(prompt.includes("#### TRANSCRIPT") && prompt.includes("exactly and only the text inside"), "prompt clearly labels the only speakable section");
  ok(prompt.includes("audio tags as silent performance cues"), "prompt interprets Claude audio tags instead of reading them aloud");
  eq(frames.length, 2, "SSE and odd PCM fragments are reassembled into aligned frames");
  ok(frames.every((frame) => frame.data.byteLength % 2 === 0), "every emitted PCM16 frame is sample aligned");
  eq(frames.at(-1).final, true, "last Gemini audio frame is terminal");
  eq(frames.at(-1).usage.characters, "[warmly] Only this <safe> sentence.".length, "usage contains only numeric speakable-character count");
  ok(!JSON.stringify(telemetry).includes("Only this"), "telemetry contains no assistant text");
  eq(body.cancelled, 1, "SSE reader is closed after completion");

  let deniedFetches = 0;
  const denied = makeAdapter(async () => { deniedFetches++; }, {
    hasAssistantTextConsent: () => false,
  });
  let deniedCategory;
  try {
    await collect(denied.synthesize({ context, segmentId: "s", text: "No upload.", voiceId: "Kore" }, new AbortController().signal));
  } catch (error) { deniedCategory = error.category; }
  eq(deniedCategory, "configuration", "assistant-text consent denial fails closed");
  eq(deniedFetches, 0, "consent denial performs no Google request");

  let fallbackVoice;
  const voiceFallback = makeAdapter(async (_url, init) => {
    fallbackVoice = JSON.parse(init.body).generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName;
    return { ok: true, status: 200, body: streamBody(encodedChunks(sseAudio([0, 0]))) };
  });
  await collect(voiceFallback.synthesize({ context, segmentId: "s", text: "Voice.", voiceId: "removed-voice" }, new AbortController().signal));
  eq(fallbackVoice, "Kore", "unknown Gemini voice falls back to the declared default");

  const unauthorized = makeAdapter(async () => ({
    ok: false,
    status: 403,
    body: streamBody([]),
  }));
  let authCategory;
  try {
    await collect(unauthorized.synthesize({ context, segmentId: "s", text: "Auth.", voiceId: "Kore" }, new AbortController().signal));
  } catch (error) { authCategory = error.category; }
  eq(authCategory, "authentication", "Google HTTP authentication failure is typed");

  let retryAttempts = 0;
  const failedBody = streamBody([]);
  const serverRetry = makeAdapter(async () => {
    retryAttempts++;
    return retryAttempts === 1
      ? { ok: false, status: 500, body: failedBody }
      : { ok: true, status: 200, body: streamBody(encodedChunks(sseAudio([0, 0]))) };
  });
  const retryFrames = await collect(serverRetry.synthesize({ context, segmentId: "s", text: "Retry once.", voiceId: "Kore" }, new AbortController().signal));
  eq(retryAttempts, 2, "preview-model HTTP 500 receives exactly one bounded retry");
  eq(retryFrames.at(-1).final, true, "bounded server retry can recover the segment before audio is emitted");
  eq(failedBody.cancelled, 1, "failed server response is closed before retry");

  const wrongRate = makeAdapter(async () => ({
    ok: true,
    status: 200,
    body: streamBody(encodedChunks(sseAudio([0, 0], "audio/L16;rate=16000"))),
  }));
  let rateCategory;
  try {
    await collect(wrongRate.synthesize({ context, segmentId: "s", text: "Rate.", voiceId: "Kore" }, new AbortController().signal));
  } catch (error) { rateCategory = error.category; }
  eq(rateCategory, "unsupported-capability", "unexpected PCM sample rate fails closed");

  let cancelledReader = 0;
  const cancelAdapter = makeAdapter(async (_url, init) => ({
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: () => new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
        cancel: async () => { cancelledReader++; },
      }),
    },
  }));
  const controller = new AbortController();
  const pending = collect(cancelAdapter.synthesize({ context, segmentId: "s", text: "Cancel.", voiceId: "Kore" }, controller.signal));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort("barge-in");
  let cancelCategory;
  try { await pending; } catch (error) { cancelCategory = error.category; }
  eq(cancelCategory, "cancelled", "barge-in abort rejects an active Gemini stream");
  ok(cancelledReader >= 1, "barge-in closes the Gemini SSE reader");

  let validationUrl;
  let validationHeader;
  const validation = await validateGeminiTtsCredential(
    { endpoint: "https://gateway.example.test/custom" },
    "validation-key",
    new AbortController().signal,
    async (url, init) => {
      validationUrl = url;
      validationHeader = init.headers["x-goog-api-key"];
      return { ok: true, status: 200, body: streamBody([]) };
    },
  );
  eq(validation.ok, true, "model metadata endpoint validates an available Gemini key");
  eq(validationUrl, `https://gateway.example.test/v1beta/models/${GEMINI_STREAMING_TTS_MODEL}`, "validation checks exact model availability");
  eq(validationHeader, "validation-key", "validation key remains in the Google header");
  const invalidValidation = await validateGeminiTtsCredential(
    {},
    "bad-key",
    new AbortController().signal,
    async () => ({ ok: false, status: 401, body: streamBody([]) }),
  );
  eq(invalidValidation.reason, "authentication", "invalid validation key is categorized without exposing it");

  report("gemini-streaming-tts");
})().catch((error) => { console.error(error); process.exit(1); });
