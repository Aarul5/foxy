const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  LocalWhisperBatchAdapter,
  LOCAL_WHISPER_PROVIDER_ID,
} = loadTs("src/main/agent/voice/providers/stt/local-whisper-batch.ts");
const {
  LocalKokoroAdapter,
  LOCAL_KOKORO_PROVIDER_ID,
} = loadTs("src/main/agent/voice/providers/tts/local-kokoro-adapter.ts");
const {
  SystemSpeechTtsAdapter,
  SYSTEM_SPEECH_CAPABILITIES,
} = loadTs("src/notch-renderer/voice/system-speech-adapter.ts");

const context = {
  traceId: "local-adapter-trace",
  sessionId: "local-adapter-session",
  turnId: 7,
  generation: 2,
  turnStartedAtMs: 100,
};

async function collect(iterable) {
  const values = [];
  for await (const value of iterable) values.push(value);
  return values;
}

function f32Frame(sequence, values, durationMs = 20) {
  const pcm = new Float32Array(values);
  return {
    sequence,
    timestampMs: sequence * durationMs,
    durationMs,
    sampleRate: 16000,
    channels: 1,
    encoding: "pcm_f32le",
    data: new Uint8Array(pcm.buffer),
  };
}

async function* frames(...items) {
  for (const item of items) yield item;
}

function wav(samples, sampleRate = 24000) {
  const bytes = Buffer.alloc(44 + samples.length * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(36 + samples.length * 2, 4);
  bytes.write("WAVE", 8);
  bytes.write("fmt ", 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((sample, index) => bytes.writeInt16LE(sample, 44 + index * 2));
  return bytes;
}

(async () => {
  let receivedPcm = null;
  let warmCalls = 0;
  let disposeCalls = 0;
  const sttTelemetry = [];
  const stt = new LocalWhisperBatchAdapter(
    {
      transcribe: async (pcm) => {
        receivedPcm = Array.from(pcm);
        return "adapter transcript";
      },
      warmup: async () => {
        warmCalls++;
      },
      dispose: () => {
        disposeCalls++;
      },
    },
    { now: () => 500, onTelemetry: (event) => sttTelemetry.push(event) },
  );
  eq(stt.capabilities.id, LOCAL_WHISPER_PROVIDER_ID, "Whisper has a stable provider ID");
  eq(stt.capabilities.streaming, false, "batch Whisper does not claim streaming");
  eq((await stt.checkHealth(context, new AbortController().signal)).state, "degraded", "cold installed model is degraded, not warmed implicitly");
  await Promise.all([stt.warmup(), stt.warmup()]);
  eq(warmCalls, 1, "Whisper warm-up is idempotent");
  eq(stt.getRuntimeState(), "warm", "Whisper reports warm after lifecycle completes");

  const sttEvents = await collect(
    stt.start(
      {
        context,
        language: "en-US",
        frames: frames(f32Frame(0, [0.25, -0.5]), f32Frame(1, [0.75])),
      },
      new AbortController().signal,
    ),
  );
  eq(receivedPcm, [0.25, -0.5, 0.75], "Whisper receives ordered normalized PCM");
  eq(sttEvents.map((event) => event.type), ["final"], "batch Whisper emits one normalized final");
  eq(sttEvents[0].transcript, "adapter transcript", "Whisper transcript is preserved");
  eq(sttEvents[0].usage.audioInputMs, 40, "Whisper reports numeric input usage");
  eq(sttTelemetry[0].outcome, "success", "Whisper emits provider telemetry");
  ok(!JSON.stringify(sttTelemetry).includes("adapter transcript"), "Whisper telemetry excludes transcript content");

  let resolveLate;
  const cancelledStt = new LocalWhisperBatchAdapter({
    transcribe: () => new Promise((resolve) => { resolveLate = resolve; }),
  });
  const sttAbort = new AbortController();
  const cancelledRead = collect(
    cancelledStt.start(
      { context, frames: frames(f32Frame(0, [0.1])) },
      sttAbort.signal,
    ),
  ).catch((error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  sttAbort.abort();
  const cancelledError = await cancelledRead;
  eq(cancelledError.category, "cancelled", "Whisper cancellation returns a typed error");
  resolveLate("late transcript");
  await new Promise((resolve) => setImmediate(resolve));

  let inputClosed = 0;
  const inputAbort = new AbortController();
  const waitingInput = {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise(() => {}),
      return: async () => {
        inputClosed++;
        return { done: true };
      },
    }),
  };
  const inputRead = collect(
    stt.start({ context, frames: waitingInput }, inputAbort.signal),
  ).catch((error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  inputAbort.abort();
  eq((await inputRead).category, "cancelled", "Whisper aborts while input is still streaming");
  eq(inputClosed, 1, "Whisper closes an aborted input iterator");

  const orderedWavs = [wav([1, 2, 3]), wav([4, 5])];
  let streamAbortCalls = 0;
  let batchCalls = 0;
  const ttsTelemetry = [];
  const tts = new LocalKokoroAdapter(
    {
      synthesizeLocal: async () => {
        batchCalls++;
        return { audio: orderedWavs[0], mime: "audio/wav" };
      },
      createSpeechStream: (_voice, _speed, onWav, onDone) => ({
        push: () => {},
        close: () => queueMicrotask(() => {
          orderedWavs.forEach(onWav);
          onDone();
        }),
        abort: () => { streamAbortCalls++; },
      }),
      warmup: async () => {},
    },
    { now: () => 700, onTelemetry: (event) => ttsTelemetry.push(event) },
  );
  eq(tts.capabilities.id, LOCAL_KOKORO_PROVIDER_ID, "Kokoro has a stable provider ID");
  eq(tts.capabilities.streaming, true, "Kokoro honestly advertises sentence streaming");
  const plan = {
    context,
    segmentId: "segment-local",
    text: "hello locally",
    voiceId: "af_bella",
    speed: 1.1,
  };
  const audio = await collect(tts.synthesize(plan, new AbortController().signal));
  eq(audio.length, 2, "Kokoro emits each WAV chunk in order");
  eq(audio.map((frame) => frame.sequence), [0, 1], "Kokoro frames are sequenced");
  eq(audio.map((frame) => frame.final), [false, true], "only the last Kokoro frame is final");
  eq(Array.from(audio[0].data), Array.from(orderedWavs[0]), "Kokoro WAV bytes remain unchanged");
  eq(audio[1].usage.bytesReceived, orderedWavs[0].length + orderedWavs[1].length, "Kokoro final usage covers every emitted frame");
  eq(ttsTelemetry[0].outcome, "success", "Kokoro emits provider telemetry");
  ok(!JSON.stringify(ttsTelemetry).includes("hello locally"), "Kokoro telemetry excludes text content");
  const batch = await tts.synthesizeBatch(plan, new AbortController().signal);
  eq(batch.mime, "audio/wav", "Kokoro batch path preserves current MIME");
  eq(batchCalls, 1, "Kokoro batch wrapper delegates exactly once");
  eq(ttsTelemetry.at(-1).outputCount, 1, "Kokoro batch path emits normalized telemetry");
  ok(!JSON.stringify(ttsTelemetry.at(-1)).includes("hello locally"), "Kokoro batch telemetry excludes text content");

  let hangingDone;
  const abortingTts = new LocalKokoroAdapter({
    synthesizeLocal: async () => ({ audio: orderedWavs[0], mime: "audio/wav" }),
    createSpeechStream: () => ({
      push: () => {},
      close: () => {},
      abort: () => { streamAbortCalls++; hangingDone?.(); },
    }),
  });
  const ttsAbort = new AbortController();
  const ttsRead = collect(abortingTts.synthesize(plan, ttsAbort.signal)).catch((error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  ttsAbort.abort();
  const ttsError = await ttsRead;
  eq(ttsError.category, "cancelled", "Kokoro stream cancellation is typed");
  ok(streamAbortCalls >= 1, "Kokoro abort reaches the underlying stream");

  const spoken = [];
  let cancelCalls = 0;
  let createdText = "";
  const voices = [
    { name: "secondary", lang: "en-US", default: false },
    { name: "default", lang: "en-US", default: true },
  ];
  const system = new SystemSpeechTtsAdapter({
    synthesis: {
      cancel: () => { cancelCalls++; },
      speak: (utterance) => spoken.push(utterance),
      getVoices: () => voices,
      addEventListener: () => {},
    },
    createUtterance: (text) => {
      createdText = text;
      return { text, voice: null, onerror: null, onend: null };
    },
  });
  let systemDone = 0;
  system.speak("**fallback** speech", () => systemDone++);
  eq(createdText, "fallback speech", "system fallback strips markdown at its own boundary");
  eq(spoken[0].voice.name, "default", "system fallback selects the OS default voice");
  spoken[0].onend();
  eq(systemDone, 1, "system fallback acknowledges natural completion");
  system.cancel();
  ok(cancelCalls >= 2, "system fallback cancels before speak and on explicit stop");
  eq(SYSTEM_SPEECH_CAPABILITIES.frameObservability, "none", "system fallback admits no frame observability");
  eq(SYSTEM_SPEECH_CAPABILITIES.cancellationAcknowledged, false, "system fallback admits unacknowledged cancellation");
  eq(SYSTEM_SPEECH_CAPABILITIES.fullDuplexEligible, false, "system fallback is excluded from full duplex");

  stt.dispose();
  eq(disposeCalls, 1, "Whisper lifecycle disposes its worker once");
  report("local-provider-adapters");
})();
