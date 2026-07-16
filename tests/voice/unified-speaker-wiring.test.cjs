const fs = require("fs");
const path = require("path");
const { ok, report, ROOT } = require("./esbuild-load.cjs");

const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
const notch = fs.readFileSync(path.join(ROOT, "src/notch-renderer/notch.tsx"), "utf8");
const tts = fs.readFileSync(path.join(ROOT, "src/notch-renderer/voice/tts.ts"), "utf8");
const defaults = fs.readFileSync(path.join(ROOT, "src/shared/voice-orchestration.ts"), "utf8");

ok(main.includes("startUnifiedSpeechTurn"), "main selects provider-neutral unified speech pipeline");
ok(main.includes("providerRegistry.startTts("), "unified segments synthesize through provider registry");
ok(main.includes("segmentFinal: true"), "one-shot and ack payloads carry normalized segment completion");
ok(main.includes("shouldPlayAck: () => recentFirstSpeechMs >= 900"), "ack is gated by measured recent first-audio latency");
ok(main.includes("activeUnifiedSpeechAbort?.()"), "barge-in cancels unified synthesis generations");
ok(notch.includes("unifiedSpeakerRef.current"), "renderer observes independent unified-speaker flag");
ok(notch.includes("encoding: d.encoding"), "normalized frame metadata crosses preload into speaker");
ok(tts.includes("new BoundedWebAudioSpeaker"), "TTS facade uses scheduled bounded Web Audio path");
ok(tts.includes("this.speaker.flush()"), "stop produces deterministic unified speaker flush");
ok(defaults.includes("unifiedSpeaker: false"), "unified speaker remains default-off kill switch");

report("unified-speaker-wiring");
