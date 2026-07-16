const fs = require("fs");
const path = require("path");
const { ok, report, ROOT } = require("./esbuild-load.cjs");

const files = {
  ipc: fs.readFileSync(path.join(ROOT, "src/shared/ipc-channels.ts"), "utf8"),
  preload: fs.readFileSync(path.join(ROOT, "src/preload.ts"), "utf8"),
  notch: fs.readFileSync(path.join(ROOT, "src/notch-renderer/notch.tsx"), "utf8"),
  main: fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8"),
  controller: fs.readFileSync(path.join(ROOT, "src/notch-renderer/voice/controller.ts"), "utf8"),
};

ok(files.ipc.includes('VOICE_AUDIO_FRAME: "voice:audio-frame"'), "frame transport has a dedicated IPC channel");
ok(files.ipc.includes("VOICE_AUDIO_STREAM_END"), "frame transport has an explicit end channel");
ok(files.ipc.includes("VOICE_AUDIO_STREAM_CANCEL"), "frame transport has an explicit cancel channel");
ok(files.preload.includes("voiceAudioFrame: (payload: VoiceCaptureFramePayload)"), "preload exposes a narrow typed frame sender");
ok(files.notch.includes("window.foxy.voiceAudioFrame(payload)"), "feature-on renderer forwards logical frames");
ok(files.notch.includes("window.foxy.voiceAudioStreamEnd(payload)"), "feature-on renderer closes frame streams explicitly");
ok(files.controller.includes("returnPcm: !streaming"), "streaming controller avoids the full-turn PCM copy");
ok(files.main.includes("new CaptureFrameAccumulator(frame.traceId)"), "main accumulates bounded frames for batch fallback");
ok(files.main.includes('stale.cancel("superseded-capture")'), "a valid new sequence-zero frame closes leaked capture streams");
ok(files.main.includes("captureStreams.clear()"), "stale capture ownership is cleared before replacement");
ok(files.main.includes("conversationManager.beginCapture(frame.traceId)"), "first validated frame enters authoritative listening");
ok(files.main.includes("stream.accumulator.stats().droppedForCapacity"), "main observes compatibility-buffer pressure");
ok(files.main.includes("settingsManager.get(\"voiceFeatureFlags\").audioWorkletCapture"), "main gates frame ingestion by the independent feature flag");
ok(files.main.includes("ipcMain.on(IPC.VOICE_AUDIO"), "legacy full-turn IPC remains available behind flag-off capture");
ok(files.preload.includes("voiceBehaviorEvent"), "renderer exposes a typed content-free behavior event sender");
ok(files.controller.includes('this.behavior("endpoint.decided"'), "endpoint decisions emit structured behavior events");
ok(files.main.includes("sanitizeVoiceBehaviorEvent(value)"), "main validates renderer behavior metadata before audit persistence");

report("audio-frame-ipc-wiring");
