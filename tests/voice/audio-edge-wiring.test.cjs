const fs = require("fs");
const path = require("path");
const { ok, report, ROOT } = require("./esbuild-load.cjs");

const notch = fs.readFileSync(path.join(ROOT, "src/notch-renderer/notch.tsx"), "utf8");
const flags = fs.readFileSync(path.join(ROOT, "src/shared/voice-orchestration.ts"), "utf8");
const wake = fs.readFileSync(path.join(ROOT, "src/notch-renderer/voice/wake-listener.ts"), "utf8");

ok(flags.includes("audioWorkletCapture: false"), "AudioWorklet capture remains default-off");
ok(notch.includes("s?.voiceFeatureFlags?.audioWorkletCapture === true"), "renderer reads the independent capture flag");
ok(notch.includes("? new AudioWorkletCapture({"), "feature-on foreground capture uses the bounded worklet facade");
ok(notch.includes("neuralVadRef.current =") && notch.includes("new LocalVoiceActivityClassifier()"), "neural VAD flag wires a production local classifier");
ok(notch.includes("localVad.reset()") && notch.includes("return undefined"), "disabled VAD resets state and falls back to RMS endpointing");
ok(notch.includes(": new Recorder()"), "feature-off foreground capture retains the legacy recorder");
ok(notch.includes("? new AdaptiveEndpointDetector({"), "feature-on capture uses adaptive endpointing");
ok(notch.includes(": new EndpointDetector()"), "feature-off capture retains the fixed endpoint kill switch");
ok(notch.includes("useAudioWorklet: () => audioWorkletCaptureRef.current"), "wake receives the same capture flag");
ok(wake.includes("sharedMicrophoneAudioEdge"), "wake can subscribe to the shared microphone edge");
ok(wake.includes("this.ringSamples > 32_000"), "wake pre-roll has an explicit two-second bound");
ok(notch.includes("voiceController?.onCaptureUnavailable()"), "fatal capture events recover foreground UI state");

report("audio-edge-wiring");
