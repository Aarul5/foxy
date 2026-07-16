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
  eq(feed(detector, 0.01, 749), "continue", "steady background noise waits below dead-air limit");
  eq(detector.feed(0.01, 20), "cancel", "steady background noise cancels at the 15-second dead-air limit");
  ok(detector.snapshot().noiseFloor > 0.009, "adaptive noise floor learns steady room noise");
}
{
  const detector = new AdaptiveEndpointDetector();
  feed(detector, 0.05, 30);
  eq(feed(detector, 0.002, 159), "continue", "missing semantic hints preserve a 3.2 second thinking pause");
  eq(detector.feed(0.002, 20), "send", "hintless hands-free speech eventually endpoints");
}
{
  const detector = new AdaptiveEndpointDetector();
  detector.updateHints({ neuralSpeechProbability: 0.9 });
  feed(detector, 0.001, 30);
  detector.updateHints({ neuralSpeechProbability: 0.1, incompletePhrase: true });
  eq(feed(detector, 0.001, 169), "continue", "incomplete phrase preserves a 3.4 second pause");
  eq(detector.feed(0.001, 20), "send", "incomplete phrase eventually endpoints");
}
{
  const detector = new AdaptiveEndpointDetector();
  detector.updateHints({ neuralSpeechProbability: 0.9 });
  feed(detector, 0.001, 30);
  detector.updateHints({ neuralSpeechProbability: 0.1 });
  eq(
    feed(detector, 0.001, 159),
    "continue",
    "VAD-only hints do not erase the conservative no-semantic margin",
  );
  eq(detector.feed(0.001, 20), "send", "VAD-only capture eventually endpoints");
}
{
  const detector = new AdaptiveEndpointDetector();
  feed(detector, 0.05, 30);
  detector.updateHints({ sttStability: 0.5 });
  eq(feed(detector, 0.002, 89), "continue", "unstable transcript waits through its 1.8 second margin");
  eq(detector.feed(0.002, 20), "send", "unstable transcript eventually endpoints");
}
{
  const detector = new AdaptiveEndpointDetector({
    ...DEFAULT_ADAPTIVE_ENDPOINT,
    mode: "wake",
  });
  feed(detector, 0.05, 30);
  eq(feed(detector, 0.002, 174), "continue", "wake mode holds a conservative 3.5 second margin without semantic hints");
  eq(detector.feed(0.002, 20), "send", "wake mode eventually endpoints after its extra margin");
}
{
  const detector = new AdaptiveEndpointDetector();
  eq(feed(detector, 0.05, 2999), "continue", "adaptive policy accepts continuous speech below 60 seconds");
  eq(detector.feed(0.05, 20), "send", "adaptive policy uses a 60 second safety cap");
}

report("adaptive-endpoint");
