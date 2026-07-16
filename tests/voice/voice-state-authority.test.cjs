const fs = require("fs");
const path = require("path");
const { loadTs, ok, eq, report, ROOT } = require("./esbuild-load.cjs");

const { rendererVoiceState } = loadTs("src/shared/voice-orchestration.ts");

eq(rendererVoiceState("idle"), "idle", "idle maps to renderer idle");
eq(rendererVoiceState("listening"), "recording", "listening maps to renderer recording");
eq(rendererVoiceState("thinking"), "thinking", "thinking maps directly");
eq(rendererVoiceState("executing_tool"), "thinking", "tool execution maps to thinking compatibility state");
eq(rendererVoiceState("speaking"), "speaking", "speaking maps directly");
eq(rendererVoiceState("interrupted"), "idle", "interruption barrier maps to safe renderer idle");

const preload = fs.readFileSync(path.join(ROOT, "src/preload.ts"), "utf8");
const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
const renderer = fs.readFileSync(path.join(ROOT, "src/notch-renderer/notch.tsx"), "utf8");
const controller = fs.readFileSync(path.join(ROOT, "src/notch-renderer/voice/controller.ts"), "utf8");

ok(preload.includes("voiceStateGet"), "preload exposes authoritative state rehydration pull");
ok(preload.includes("onVoiceState"), "preload exposes authoritative state subscription");
ok(preload.includes("voicePlaybackEvent"), "preload exposes narrow playback acknowledgements");
ok(main.includes("new ManagedVoiceSession"), "main routes legacy session through compatibility facade");
ok(main.includes("IPC.VOICE_STATE_GET"), "main serves current manager state after window recreation");
ok(main.includes("eventOrchestration === true"), "manager path remains behind default-off feature flag");
ok(renderer.includes("orchestrationEnabledRef.current"), "renderer gates local visual state when manager is authoritative");
ok(renderer.includes("applyAuthoritativeVoiceState"), "renderer derives compatibility state from manager snapshots");
ok(renderer.includes('voiceState === "recording" ? "listening" : voiceState'), "recording is presented to the user as listening");
ok(controller.includes("reportPlayback"), "renderer playback lifecycle reports back to main authority");
ok(!preload.includes("reduceVoiceEvent"), "renderer cannot invoke or own the authoritative reducer");

report("voice-state-authority");
