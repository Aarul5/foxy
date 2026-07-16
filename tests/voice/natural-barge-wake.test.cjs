const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { WakeListener } = loadTs("src/notch-renderer/voice/wake-listener.ts");

async function make(mode, preempted) {
  let subscriber;
  const sent = [];
  const listener = new WakeListener({
    send: (pcm, during, duplexMode, wasPreempted) =>
      sent.push({ pcm, during, duplexMode, preempted: wasPreempted }),
    state: () => preempted ? "idle" : "speaking",
    useAudioWorklet: () => true,
    edge: { subscribe: async (value) => { subscriber = value; return () => {}; } },
    duplexMode: () => mode,
    consumeAcceptedBarge: () => preempted,
  });
  await listener.start();
  const emit = (rms) => subscriber.onFrame({
    sequence: 0, timestampMs: 0, durationMs: 20, sampleRate: 16000,
    channels: 1, rms, clippedSamples: 0, data: new Float32Array(320).fill(rms),
  });
  for (let i = 0; i < 18; i++) emit(0.05);
  for (let i = 0; i < 13; i++) emit(0.002);
  listener.stop();
  return sent;
}

(async () => {
  const accepted = await make("full", true);
  eq(accepted.length, 1, "preempted natural barge continues through local wake capture");
  eq(accepted[0].during, "speaking", "preempted burst preserves playback context after renderer becomes idle");
  eq(accepted[0].duplexMode, "full", "qualified duplex mode is bound to replacement transcript");
  eq(accepted[0].preempted, true, "main can avoid double-aborting the preempted generation");

  const half = await make("half", false);
  eq(half.length, 0, "half duplex suppresses automatic playback-time transcription");
  report("natural-barge-wake");
})().catch((error) => { console.error(error); process.exit(1); });
