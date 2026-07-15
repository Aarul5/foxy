const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  AdaptiveEndpointDetector,
  DEFAULT_ADAPTIVE_ENDPOINT,
} = loadTs("src/notch-renderer/voice/endpoint.ts");

const feed = (detector, rms, frames, frameMs = 20) => {
  let verdict = "continue";
  for (let index = 0; index < frames; index++) verdict = detector.feed(rms, frameMs);
  return verdict;
};

{
  const detector = new AdaptiveEndpointDetector();
  eq(feed(detector, 0.01, 249), "continue", "steady background noise waits below dead-air limit");
  eq(detector.feed(0.01, 20), "cancel", "steady background noise cancels as dead air");
  ok(detector.snapshot().noiseFloor > 0.009, "adaptive noise floor learns steady room noise");
}
{
  const detector = new AdaptiveEndpointDetector();
  feed(detector, 0.05, 30);
  eq(feed(detector, 0.002, 44), "continue", "adaptive endpoint preserves the 900 ms silence margin");
  eq(detector.feed(0.002, 20), "send", "speech plus 900 ms silence sends");
}
{
  const detector = new AdaptiveEndpointDetector();
  detector.updateHints({ neuralSpeechProbability: 0.9 });
  feed(detector, 0.001, 30);
  detector.updateHints({ neuralSpeechProbability: 0.1, incompletePhrase: true });
  eq(feed(detector, 0.001, 62), "continue", "incomplete phrase extends the silence margin");
  eq(detector.feed(0.001, 20), "send", "incomplete phrase sends after its 350 ms margin");
}
{
  const detector = new AdaptiveEndpointDetector();
  feed(detector, 0.05, 30);
  detector.updateHints({ sttStability: 0.5 });
  eq(feed(detector, 0.002, 54), "continue", "unstable transcript waits through the base margin");
  eq(detector.feed(0.002, 20), "send", "unstable transcript adds the configured 200 ms margin");
}
{
  const detector = new AdaptiveEndpointDetector({
    ...DEFAULT_ADAPTIVE_ENDPOINT,
    mode: "wake",
  });
  feed(detector, 0.05, 30);
  eq(feed(detector, 0.002, 52), "continue", "wake mode holds a conservative extra margin");
  eq(detector.feed(0.002, 20), "send", "wake mode eventually endpoints after its extra margin");
}
{
  const detector = new AdaptiveEndpointDetector();
  eq(feed(detector, 0.05, 750), "send", "adaptive policy retains the 15 second hard cap");
}

report("adaptive-endpoint");
