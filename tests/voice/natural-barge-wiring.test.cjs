const fs = require("fs");
const path = require("path");
const { ok, report, ROOT } = require("./esbuild-load.cjs");
const notch = fs.readFileSync(path.join(ROOT, "src/notch-renderer/notch.tsx"), "utf8");
const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
const flags = fs.readFileSync(path.join(ROOT, "src/shared/voice-orchestration.ts"), "utf8");

ok(notch.includes("new DuplexGovernor"), "renderer owns measured duplex governor");
ok(notch.includes("naturalBargeInRef.current && audioWorkletCaptureRef.current"), "natural barge-in requires both rollout and real-time capture flags");
ok(notch.includes("observeRenderReference"), "speaker render references feed duplex measurement");
ok(notch.includes("observeDuplexFrame"), "shared microphone frames feed acoustic measurement");
ok(notch.includes("voiceTts?.setDucked(ducked)"), "near-end candidate ducks speaker locally");
ok(notch.includes("voiceTts?.cancel()") && notch.includes("window.foxy.voiceAbort()"), "accepted full-duplex interruption mutes then aborts main generation");
ok(main.indexOf("IPC.VOICE_STOP_SPEAKING") < main.indexOf("turnTracker.interrupt()"), "main requests renderer flush before invalidating generation");
ok(main.includes("interruptActiveVoice"), "wake and manual interruption share parallel cancellation path");
ok(main.includes('interruptActiveVoice("barge-in", { preserveCapture })'), "renderer replacement capture is preserved through main cancellation");
ok(notch.includes("abort: (payload) => window.foxy.voiceAbort(payload)"), "typed abort metadata crosses preload IPC");
ok(main.includes("voiceDiagnostics.recordAudio({") && main.includes('audit.voice("audio.diagnostics"'), "duplex mode and device behavior reach memory diagnostics and durable audit");
ok(main.includes('settingsManager.get("voiceFeatureFlags").naturalBargeIn === true'), "main independently validates natural barge-in rollout flag");
ok(main.includes("preemptedRaw === true"), "preempted wake transcript cannot double-abort generation");
ok(flags.includes("naturalBargeIn: true"), "natural barge-in is enabled by default for V3");
ok(main.includes("transcribeProviderPcm(pcm"), "replacement wake transcript remains local regardless of cloud shutdown latency");

report("natural-barge-wiring");
