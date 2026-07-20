const fs = require("fs");
const path = require("path");
const { ok, report, ROOT } = require("./esbuild-load.cjs");

const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
const ipc = fs.readFileSync(path.join(ROOT, "src/main/ipc-handlers.ts"), "utf8");
const preload = fs.readFileSync(path.join(ROOT, "src/preload.ts"), "utf8");
const panel = fs.readFileSync(path.join(ROOT, "src/usage-panel/panel.tsx"), "utf8");
const flags = fs.readFileSync(path.join(ROOT, "src/shared/voice-orchestration.ts"), "utf8");
const brain = fs.readFileSync(path.join(ROOT, "src/main/agent/voice/brain.ts"), "utf8");
const settings = fs.readFileSync(path.join(ROOT, "src/main/settings-manager.ts"), "utf8");

ok(main.includes("new VoiceProviderSelector"), "production voice composition owns the hybrid selector");
ok(main.includes("profileCircuits.snapshot"), "selection consults a profile/provider/leg circuit");
ok(main.includes("new ProviderFallbackBudget"), "STT and TTS operations use bounded fallback budgets");
ok(main.includes("voiceDiagnostics.recordSelection"), "provider choices are recorded without content");
ok(main.includes("voiceDiagnostics.recordSpan"), "turn latency feeds the local waterfall");
ok(main.includes("new VoiceRolloutController"), "production composition owns automatic rollback");
ok(main.includes('"post-cancel-output"') && main.includes("late output"), "late output can disable affected rollout gates");
ok(main.includes('voiceRollout.record("state-violation"'), "state violations fail the reducer rollout closed");
ok(main.includes('interruptActiveVoice("orchestration-flag-disabled")'), "orchestration rollback cancels the active generation before legacy fallback");
ok(main.includes('voiceRollout.record("echo-self-trigger"'), "echo self-trigger feeds duplex rollback");
ok(main.includes('"credential-privacy"') && main.includes("transmitted && !consent"), "unexpected cloud usage fails affected cloud gates closed");
ok(
  main.includes("profileProbeTimer") &&
    main.includes("canRunProviderRecoveryProbe") &&
    main.includes("probeRecoverableProviderCircuits"),
  "half-open health probes run only during tested content-free recovery gaps",
);
ok(main.includes("net.isOnline()") && main.includes("currentDeviceLoad()"), "selection includes network and local load signals");
ok(main.includes("flags.autoProviderSelection") && flags.includes("autoProviderSelection: false"), "automatic provider choice is independently default-off");
ok(ipc.includes("getVoiceDiagnostics().snapshot()"), "provider status returns redacted diagnostic snapshot");
ok(ipc.includes("VOICE_DIAGNOSTICS_MODE") && preload.includes("voiceDiagnosticsMode"), "diagnostic mode has a dedicated bounded IPC");
ok(preload.includes("voiceDiagnosticsAudio") && panel.includes("speakerUnderruns"), "renderer audio quality reaches the diagnostics view");
ok(panel.includes("never audio, transcripts, prompts, tool results, or API keys"), "UI states the content-free diagnostics boundary");
ok(panel.includes("setInterval(() => void loadProviderStatus(), 2_000)"), "open diagnostics refreshes live without a restart");
ok(!panel.includes("resolveCredential") && !ipc.includes("getCredential("), "renderer diagnostics has no credential read path");
ok(main.includes("persistentStreaming: !claudeExec.shell"), "native Claude installs enable the reusable read-only model lane");
ok(main.includes("voiceBrain.dispose()"), "application shutdown tears down the reusable model process");
ok(brain.includes("!authorization") && brain.includes('(model ?? this.opts.model) === "haiku"'), "only normal Haiku turns can enter the reusable model lane");
ok(brain.includes("disallowedTools: this.opts.writeTools") && brain.includes("allowedTools: this.opts.readTools"), "the reusable lane remains read-only");
ok(main.includes('audit.voice("model.lane"'), "model lane lifecycle and failure events reach the behavior audit");
ok(settings.includes("migrateVoiceHotkey(raw.voiceHotkey)"), "existing installs migrate away from the Markdown-conflicting voice shortcut");

report("voice-production-wiring");
