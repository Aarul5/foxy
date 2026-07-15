const fs = require("fs");
const path = require("path");
const { ok, eq, report, ROOT } = require("./esbuild-load.cjs");

const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
const defaults = fs.readFileSync(
  path.join(ROOT, "src/shared/voice-provider-settings.ts"),
  "utf8",
);

ok(main.includes("new VoiceProviderRegistry"), "main owns a provider registry");
ok(main.includes("providerRegistry.register(localWhisperProvider)"), "local Whisper is registered by stable adapter");
ok(main.includes("providerRegistry.register(localKokoroProvider)"), "local Kokoro is registered by stable adapter");
ok(main.includes("if (!orchestrationEnabled()) return nativeWhisper.transcribe(pcm)"), "feature-off STT remains the exact legacy path");
ok(main.includes("providerRegistry.startStt("), "feature-on STT resolves through the registry");
ok(main.includes("if (!orchestrationEnabled()) return synthesizeLocal(text, voice, speed)"), "feature-off batch TTS remains the exact legacy path");
ok(main.includes("return selectedKokoro().createTextStream("), "feature-on streaming TTS resolves through registry lookup");
ok(main.includes("if (enabled) {"), "voice enablement guards model warm-up");
ok(main.includes("providerRegistry.checkHealth("), "startup performs non-warming provider health checks");
ok(main.includes("providerRegistry.dispose()"), "provider workers are disposed at shutdown");
ok(defaults.includes('LOCAL_WHISPER_BATCH_PROVIDER_ID = "local-whisper-batch"'), "settings default matches registered Whisper ID");
ok(defaults.includes('LOCAL_KOKORO_PROVIDER_ID = "local-kokoro"'), "settings default matches registered Kokoro ID");

const enabledBlock = main.slice(
  main.indexOf("const applyVoiceEnabled"),
  main.indexOf("console.log(\n      \"[VOICE] orchestration feature flags"),
);
eq(
  enabledBlock.includes("providerRegistry.warmup(") &&
    enabledBlock.includes(": providers.localSttId"),
  true,
  "selected batch or streaming STT warm-up occurs only from voice enablement",
);
eq(
  enabledBlock.includes("providerRegistry.warmup(providers.localTtsId)"),
  true,
  "registry TTS warm-up occurs only from voice enablement",
);

report("provider-runtime-wiring");
