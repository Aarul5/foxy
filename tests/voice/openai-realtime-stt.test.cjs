const { EventEmitter } = require("events");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");

const {
  OpenAiRealtimeSttAdapter,
  OPENAI_REALTIME_STT_PROVIDER_ID,
  validateOpenAiRealtimeCredential,
} = loadTs("src/main/agent/voice/providers/stt/cloud/openai-realtime-stt.ts");

const context = {
  traceId: "trace-cloud-stt",
  sessionId: "session-1",
  turnId: 7,
  generation: 3,
  turnStartedAtMs: 1,
};

class FakeSocket extends EventEmitter {
  constructor(onClientEvent, autoOpen = true) {
    super();
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.sent = [];
    this.closeCount = 0;
    this.onClientEvent = onClientEvent;
    if (autoOpen) setImmediate(() => { this.readyState = 1; this.emit("open"); });
  }
  send(encoded, callback) {
    const event = JSON.parse(encoded);
    this.sent.push(event);
    this.onClientEvent?.(event, this);
    callback?.();
  }
  close() {
    this.closeCount++;
    this.readyState = 3;
  }
  server(event) {
    this.emit("message", Buffer.from(JSON.stringify(event)));
  }
}

function frames(count = 2) {
  return (async function* () {
    for (let sequence = 0; sequence < count; sequence++) {
      const samples = new Float32Array(320);
      samples.fill(sequence ? -0.25 : 0.25);
      yield {
        sequence,
        timestampMs: sequence * 20,
        durationMs: 20,
        sampleRate: 16000,
        channels: 1,
        encoding: "pcm_f32le",
        data: new Uint8Array(samples.buffer),
      };
    }
  })();
}

function adapterWith(factory, extra = {}) {
  return new OpenAiRealtimeSttAdapter({
    resolveProfile: () => ({
      profileId: "openai-profile",
      apiKey: "secret-never-logged",
      validationStatus: "valid",
      endpoint: "https://gateway.example.test/voice",
    }),
    hasMicrophoneConsent: () => true,
    socketFactory: factory,
    ...extra,
  });
}

async function collect(iterable) {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values;
}

(async () => {
  let socket;
  let socketUrl;
  let socketOptions;
  const telemetry = [];
  const adapter = adapterWith((url, options) => {
    socketUrl = url;
    socketOptions = options;
    socket = new FakeSocket((event, peer) => {
      if (event.type === "session.update") {
        peer.server({ type: "session.updated" });
      }
      if (event.type === "input_audio_buffer.commit") {
        peer.server({
          type: "conversation.item.input_audio_transcription.delta",
          delta: "hello ",
        });
        peer.server({
          type: "conversation.item.input_audio_transcription.delta",
          delta: "world",
        });
        peer.server({
          type: "conversation.item.input_audio_transcription.completed",
          transcript: "hello world",
        });
      }
    });
    return socket;
  }, { onTelemetry: (event) => telemetry.push(event) });

  const events = await collect(adapter.start({ context, language: "en-US", frames: frames() }, new AbortController().signal));
  eq(adapter.capabilities.id, OPENAI_REALTIME_STT_PROVIDER_ID, "adapter exposes stable ID");
  eq(socketUrl, "wss://gateway.example.test/v1/realtime?intent=transcription", "HTTPS profile endpoint is converted to bounded realtime WebSocket URL");
  ok(socketOptions.headers.Authorization === "Bearer secret-never-logged", "credential is confined to authenticated socket headers");
  const update = socket.sent.find((event) => event.type === "session.update");
  eq(update.session.audio.input.format.rate, 24000, "session requests 24 kHz PCM");
  eq(update.session.audio.input.transcription.model, "gpt-realtime-whisper", "approved transcription model is selected");
  eq(update.session.audio.input.turn_detection, null, "Foxy owns endpoint commit timing");
  const appends = socket.sent.filter((event) => event.type === "input_audio_buffer.append");
  eq(appends.length, 2, "each accepted microphone frame is uploaded once");
  eq(Buffer.from(appends[0].audio, "base64").length, 960, "20 ms 16 kHz float frame becomes 24 kHz PCM16");
  eq(events.filter((event) => event.type === "final").length, 1, "provider emits exactly one final");
  eq(events.at(-1).transcript, "hello world", "server final is authoritative");
  eq(events.at(-1).usage.audioInputMs, 40, "numeric usage records audio duration without content");
  eq(telemetry[0].outcome, "success", "successful stream emits provider telemetry");
  ok(!JSON.stringify(telemetry).includes("hello"), "telemetry contains no transcript content");
  ok(socket.closeCount >= 1, "completed socket is closed");

  let deniedFactoryCalls = 0;
  const denied = new OpenAiRealtimeSttAdapter({
    resolveProfile: () => ({ profileId: "p", apiKey: "k", validationStatus: "valid" }),
    hasMicrophoneConsent: () => false,
    socketFactory: () => { deniedFactoryCalls++; return new FakeSocket(); },
  });
  let deniedCategory;
  try { await collect(denied.start({ context, frames: frames(1) }, new AbortController().signal)); }
  catch (error) { deniedCategory = error.category; }
  eq(deniedCategory, "configuration", "missing cloud microphone consent fails closed");
  eq(deniedFactoryCalls, 0, "consent denial creates no network socket");

  const invalidProfile = new OpenAiRealtimeSttAdapter({
    resolveProfile: () => ({ profileId: "p", apiKey: "k", validationStatus: "untested" }),
    hasMicrophoneConsent: () => true,
    socketFactory: () => { throw new Error("must not connect"); },
  });
  let invalidProfileCategory;
  try { await collect(invalidProfile.start({ context, frames: frames(1) }, new AbortController().signal)); }
  catch (error) { invalidProfileCategory = error.category; }
  eq(invalidProfileCategory, "authentication", "unvalidated credentials cannot upload audio");

  let rateSocket;
  const rateLimited = adapterWith(() => {
    rateSocket = new FakeSocket((event, peer) => {
      if (event.type === "input_audio_buffer.commit") {
        peer.server({ type: "error", error: { code: "rate_limit_exceeded" } });
      }
    });
    return rateSocket;
  });
  let rateCategory;
  try { await collect(rateLimited.start({ context, frames: frames(1) }, new AbortController().signal)); }
  catch (error) { rateCategory = error.category; }
  eq(rateCategory, "rate-limit", "server rate limit becomes typed provider failure");

  let malformedSocket;
  const malformed = adapterWith(() => {
    malformedSocket = new FakeSocket((event, peer) => {
      if (event.type === "input_audio_buffer.commit") peer.emit("message", Buffer.from("{"));
    });
    return malformedSocket;
  });
  let malformedCategory;
  try { await collect(malformed.start({ context, frames: frames(1) }, new AbortController().signal)); }
  catch (error) { malformedCategory = error.category; }
  eq(malformedCategory, "protocol", "malformed server JSON fails closed");

  let cancelSocket;
  const cancellable = adapterWith(() => {
    cancelSocket = new FakeSocket(undefined, false);
    return cancelSocket;
  });
  const cancelController = new AbortController();
  const pending = collect(cancellable.start({ context, frames: frames(1) }, cancelController.signal));
  setImmediate(() => cancelController.abort("barge-in"));
  let cancelCategory;
  try { await pending; } catch (error) { cancelCategory = error.category; }
  eq(cancelCategory, "cancelled", "abort terminates a connecting stream");
  ok(cancelSocket.closeCount >= 1, "abort immediately closes transport");

  const healthy = await adapter.checkHealth(context, new AbortController().signal);
  eq(healthy.state, "healthy", "health reads validated profile state without a network probe");

  let requestedUrl;
  const valid = await validateOpenAiRealtimeCredential(
    { endpoint: "https://gateway.example.test/base" },
    "credential",
    new AbortController().signal,
    async (url) => { requestedUrl = url; return { ok: true, status: 200 }; },
  );
  eq(valid.ok, true, "credential validator accepts successful model lookup");
  eq(requestedUrl, "https://gateway.example.test/v1/models/gpt-realtime-whisper", "credential validation respects approved HTTPS gateway origin");
  const invalid = await validateOpenAiRealtimeCredential(
    {}, "bad", new AbortController().signal, async () => ({ ok: false, status: 401 }),
  );
  eq(invalid.reason, "authentication", "credential validator types invalid authentication");

  report("openai-realtime-stt");
})().catch((error) => { console.error(error); process.exit(1); });
