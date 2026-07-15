const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { WakeListener } = loadTs("src/notch-renderer/voice/wake-listener.ts");

(async () => {
  let subscriber;
  let unsubscribed = 0;
  let subscribeCalls = 0;
  const sent = [];
  let state = "idle";
  const edge = {
    subscribe: async (value) => {
      subscribeCalls++;
      subscriber = value;
      return () => unsubscribed++;
    },
  };
  const listener = new WakeListener({
    send: (pcm, during) => sent.push({ pcm, during }),
    state: () => state,
    useAudioWorklet: () => true,
    edge,
  });
  await listener.start();
  ok(listener.isRunning(), "wake listener starts on the shared AudioWorklet edge");
  eq(subscribeCalls, 1, "wake listener acquires one shared-edge subscription");
  const emit = (rms) => subscriber.onFrame({
    sequence: 0,
    timestampMs: 0,
    durationMs: 20,
    sampleRate: 16000,
    channels: 1,
    rms,
    clippedSamples: 0,
    data: new Float32Array(320).fill(rms),
  });
  for (let index = 0; index < 18; index++) emit(0.05);
  for (let index = 0; index < 13; index++) emit(0.002);
  eq(sent.length, 1, "shared wake frames preserve local burst gating");
  eq(sent[0].during, "idle", "idle shared capture preserves wake routing tag");
  ok(sent[0].pcm.length <= 32000, "wake pre-roll remains bounded to two seconds");
  state = "recording";
  for (let index = 0; index < 120; index++) emit(0.002);
  for (let index = 0; index < 18; index++) emit(0.05);
  for (let index = 0; index < 13; index++) emit(0.002);
  eq(sent.length, 1, "foreground recording suppresses shared wake snapshots");
  listener.stop();
  eq(unsubscribed, 1, "stopping wake releases only its shared-edge subscription");
  report("wake-audio-edge");
})();
