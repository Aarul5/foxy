const { loadTs, ok, report } = require("./esbuild-load.cjs");
const { LocalVoiceActivityClassifier } = loadTs(
  "src/notch-renderer/voice/local-vad.ts",
);

const silence = new Float32Array(320);
const voice = new Float32Array(320);
for (let index = 0; index < voice.length; index++) {
  voice[index] = 0.08 * Math.sin((2 * Math.PI * 220 * index) / 16_000);
}

const classifier = new LocalVoiceActivityClassifier();
for (let index = 0; index < 20; index++) classifier.classify(silence);
ok(classifier.snapshot().probability < 0.2, "steady silence stays below speech probability");
classifier.classify(voice);
const speechProbability = classifier.classify(voice);
ok(speechProbability >= 0.65, "two voiced frames cross the speech threshold");
const hangoverProbability = classifier.classify(silence);
ok(hangoverProbability >= 0.55, "speech hangover bridges a short unvoiced frame");
for (let index = 0; index < 30; index++) classifier.classify(silence);
ok(classifier.snapshot().probability < 0.35, "sustained silence releases the speech decision");
classifier.reset();
ok(classifier.snapshot().probability === 0, "reset clears per-capture classifier state");
ok(classifier.classify(new Float32Array()) === 0, "empty input fails closed as silence");

report("local-vad");
