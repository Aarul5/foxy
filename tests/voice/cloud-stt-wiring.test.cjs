const fs = require("fs");
const path = require("path");
const { ok, report, ROOT } = require("./esbuild-load.cjs");

const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
const defaults = fs.readFileSync(path.join(ROOT, "src/shared/voice-orchestration.ts"), "utf8");
const preload = fs.readFileSync(path.join(ROOT, "src/preload.ts"), "utf8");
const notch = fs.readFileSync(path.join(ROOT, "src/notch-renderer/notch.tsx"), "utf8");

ok(main.includes("providerRegistry.register(openAiRealtimeSttProvider)"), "cloud STT is registered by stable adapter");
ok(main.includes('flags.cloudStt === true'), "cloud STT requires its independent feature flag");
ok(main.includes('providers.allowCloudMicrophoneAudio === true'), "cloud STT requires explicit microphone-audio consent");
ok(main.includes('resolveOpenAiProfile()?.validationStatus === "valid"'), "cloud STT requires a validated credential profile");
ok(main.includes('providers.sttPreference !== "local"'), "local preference cannot select cloud");
ok(main.includes("selectedRealtimeSttProviderId"), "push-to-talk provider is selected only when a first frame arrives");
ok(main.includes('stream.providerId === OPENAI_REALTIME_STT_PROVIDER_ID'), "cloud fallback uses a provider-specific replay boundary");
ok(main.includes("allowAutomaticLocalFallback"), "local replay is governed by explicit fallback policy");
ok(main.includes("activeProviderSttAbort?.abort(\"cloud-stt-policy-revoked\")"), "revoking cloud policy cancels active upload");
ok(main.includes("IPC.VOICE_REMOTE_AUDIO_STATE"), "main reports active remote-audio state");
ok(preload.includes("onVoiceRemoteAudioState"), "preload exposes only remote-audio status metadata");
ok(notch.includes("cloud mic"), "notch visibly identifies active cloud microphone upload");
ok(main.includes("await transcribeProviderPcm(pcm, randomUUID())"), "wake audio remains on the local batch path before wake acceptance");
ok(defaults.includes("cloudStt: false"), "cloud STT remains default-off");
ok(!main.includes("transcript=${event.transcript}"), "cloud provider telemetry does not log transcript text");

report("cloud-stt-wiring");
