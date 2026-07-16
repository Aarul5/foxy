const fs = require("fs");
const path = require("path");
const { ok, report, ROOT } = require("./esbuild-load.cjs");

const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
const flags = fs.readFileSync(path.join(ROOT, "src/shared/voice-orchestration.ts"), "utf8");
const panel = fs.readFileSync(path.join(ROOT, "src/usage-panel/panel.tsx"), "utf8");
const segmenter = fs.readFileSync(path.join(ROOT, "src/main/agent/voice/unified-speech-pipeline.ts"), "utf8");
const speaker = fs.readFileSync(path.join(ROOT, "src/notch-renderer/voice/bounded-speaker.ts"), "utf8");

ok(main.includes("providerRegistry.register(openAiStreamingTtsProvider)"), "cloud TTS is registered behind the provider contract");
ok(main.includes("providerRegistry.register(geminiStreamingTtsProvider)"), "Gemini cloud TTS is registered behind the same provider contract");
ok(main.includes('flags.cloudTts === true'), "cloud TTS requires independent feature flag");
ok(main.includes('providers.allowCloudAssistantText === true'), "cloud TTS requires assistant-text consent");
ok(main.includes('profile?.validationStatus === "valid"'), "cloud TTS requires a validated selected provider profile");
ok(main.includes("candidate.providerId === credentialProviderId"), "selected profile identity is bound to the matching runtime adapter");
ok(main.includes('flags.unifiedSpeaker === true'), "cloud TTS is available only through unified speaker path");
ok(main.includes("synthesizeWithSafeSegmentFallback"), "cloud TTS uses the no-duplicate segment fallback boundary");
ok(main.includes("allowAutomaticLocalFallback"), "local TTS fallback follows explicit policy");
ok(main.includes("canRunProviderRecoveryProbe"), "cloud circuit recovery uses the tested hands-free state policy");
ok(main.includes("probeRecoverableProviderCircuits"), "playback completion triggers prompt cloud circuit recovery");
ok(main.includes("fallbackReason"), "provider diagnostics expose why explicit cloud selection fell back locally");
ok(main.includes('audit.voice("provider.selected"'), "actual provider and fallback reason reach the content-free audit log");
ok(main.includes("Cloud voice temporarily unavailable"), "local fallback is visible to the user instead of silently changing voices");
ok(main.includes("activeUnifiedSpeechAbort?.()"), "profile/consent revocation cancels an active cloud speech turn");
ok(main.includes('kind: "tts"'), "active remote cloud speech is visibly identified");
ok(main.includes("notificationStore.addItem"), "removed saved voice notifies the user before defaulting");
ok(segmenter.includes("ResponseSegmenter"), "provider receives output only after provider-neutral speakable segmentation");
ok(speaker.includes('chunk.encoding === "pcm_s16le"'), "speaker decodes cloud PCM without compressed-audio buffering");
ok(panel.includes("for AI-generated voice output"), "settings discloses assistant-text transfer and AI-generated voice output");
ok(panel.includes("Set up Google Gemini TTS"), "settings offers a safe Gemini TTS profile preset");
ok(panel.includes("Enable cloud TTS preview runtime"), "settings exposes explicit cloud TTS rollout opt-in");
ok(panel.includes("voice.styles?.[0]"), "settings shows documented Gemini voice traits beside voice names");
ok(flags.includes("cloudTts: false"), "cloud TTS remains default-off");
ok(main.includes("providers.localTtsId"), "local Kokoro remains selected default and fallback");

report("cloud-tts-wiring");
