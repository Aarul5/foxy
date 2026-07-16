const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceController } = loadTs("src/notch-renderer/voice/controller.ts");
const {
  AdaptiveEndpointDetector,
  ManualEndpointDetector,
} = loadTs("src/notch-renderer/voice/endpoint.ts");

const F = 256;
const SPEECH = 0.05;
const QUIET = 0.003;

function mk() {
  const calls = { sent: [], started: 0, stopped: 0 };
  let onFrame = null;
  const c = new VoiceController({
    recorder: {
      start: async (cb) => {
        calls.started++;
        onFrame = cb;
      },
      stop: () => {
        calls.stopped++;
        return new Float32Array([0.1, 0.2]);
      },
    },
    createEndpoint: (trigger) =>
      trigger === "manual"
        ? new ManualEndpointDetector()
        : new AdaptiveEndpointDetector(),
    tts: { speak: () => {}, playChunk: () => {}, cancel: () => {} },
    sendAudio: (payload) => calls.sent.push(payload),
    abort: () => {},
    setState: () => {},
  });
  return { c, calls, frame: (rms) => onFrame && onFrame(rms, F) };
}

(async () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  // 1. Speech then sustained silence → auto-send without a second tap.
  {
    const { c, calls, frame } = mk();
    c.toggle("hands-free"); // start automatic hands-free recording
    await tick(); // let start() resolve so onFrame is wired
    eq(c.getState(), "recording", "recording after tap");
    for (let i = 0; i < 4; i++) frame(SPEECH); // ~1s speech
    for (let i = 0; i < 13; i++) frame(QUIET); // >3.2s without semantic hints
    eq(c.getState(), "thinking", "auto-endpoint sent the turn");
    eq(calls.sent.length, 1, "audio sent once");
    eq(calls.sent[0].pcm.length, 2, "PCM is carried in the envelope");
    ok(!!calls.sent[0].traceId, "capture trace id is carried to main");
    ok(
      calls.sent[0].endpointAtMs >= calls.sent[0].captureStartedAtMs,
      "capture latency timestamps are ordered",
    );
  }

  // 2. Frames arriving after the send are ignored (no double-send).
  {
    const { c, calls, frame } = mk();
    c.toggle("hands-free");
    await tick();
    for (let i = 0; i < 4; i++) frame(SPEECH);
    for (let i = 0; i < 13; i++) frame(QUIET);
    for (let i = 0; i < 6; i++) frame(QUIET); // stragglers
    eq(calls.sent.length, 1, "still exactly one send");
  }

  // 3. Manual second tap still works before the endpoint fires.
  {
    const { c, calls, frame } = mk();
    c.toggle();
    await tick();
    frame(SPEECH);
    c.toggle(); // manual stop wins
    eq(c.getState(), "thinking", "manual stop sent");
    eq(calls.sent.length, 1, "one send");
  }

  // 4. Silence-only recording: endpoint never fires (min-speech gate) until cap.
  {
    const { c, calls, frame } = mk();
    c.toggle();
    await tick();
    for (let i = 0; i < 10; i++) frame(QUIET); // 2.5s of nothing
    eq(c.getState(), "recording", "still recording through silence");
    eq(calls.sent.length, 0, "nothing sent yet");
  }

  // 5. Push-to-talk owns the floor until the second hotkey, even through a
  // long thinking pause that would endpoint hands-free speech.
  {
    const { c, calls, frame } = mk();
    c.toggle("manual");
    await tick();
    for (let i = 0; i < 4; i++) frame(SPEECH);
    for (let i = 0; i < 16; i++) frame(QUIET); // ~4.1 second pause
    eq(c.getState(), "recording", "manual capture survives a thoughtful pause");
    eq(calls.sent.length, 0, "manual capture never submits from silence");
    c.toggle("manual");
    eq(c.getState(), "thinking", "second hotkey submits the complete manual turn");
    eq(calls.sent.length, 1, "manual turn submits exactly once");
  }

  // 6. Permission/device loss cannot strand the controller in recording.
  {
    const { c, calls } = mk();
    c.toggle();
    await tick();
    c.onCaptureUnavailable();
    eq(c.getState(), "idle", "capture loss returns the controller to idle");
    eq(calls.stopped, 1, "capture loss releases the recorder");
    eq(calls.sent.length, 0, "capture loss never sends a partial batch turn");
  }

  report("controller-endpoint");
})();
