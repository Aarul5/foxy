const fs = require("fs");
const path = require("path");
const { loadTs, ok, eq, report, ROOT } = require("./esbuild-load.cjs");

const {
  SettingsWriteValidationError,
  validateRendererSettingWrite,
} = loadTs("src/main/settings-write-policy.ts");
const {
  defaultVoiceProviderSettings,
} = loadTs("src/shared/voice-provider-settings.ts");

function capture(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

for (const key of ["voiceWakeEnabled", "greetingEnabled"]) {
  eq(validateRendererSettingWrite(key, true), { key, value: true }, `${key} accepts boolean`);
  ok(capture(() => validateRendererSettingWrite(key, "true")) instanceof SettingsWriteValidationError, `${key} rejects string boolean`);
}

eq(validateRendererSettingWrite("voiceTtsVoice", "bf_emma").value, "bf_emma", "voice id accepts a bounded identifier");
ok(capture(() => validateRendererSettingWrite("voiceTtsVoice", "../voice")), "voice id rejects traversal");
for (const speed of [0.8, 1.1, 1.3]) {
  eq(validateRendererSettingWrite("voiceTtsSpeed", speed).value, speed, `speed ${speed} is accepted`);
}
for (const speed of [0.79, 1.31, NaN, "1.1"]) {
  ok(capture(() => validateRendererSettingWrite("voiceTtsSpeed", speed)), `invalid speed ${String(speed)} is rejected`);
}

const validProviders = {
  ...defaultVoiceProviderSettings(),
  preferredLanguage: "ta-in",
};
const normalized = validateRendererSettingWrite("voiceProviders", validProviders);
eq(normalized.value.preferredLanguage, "ta-IN", "provider locale is normalized at write boundary");

const malformedProviderError = capture(() =>
  validateRendererSettingWrite("voiceProviders", {
    ...validProviders,
    allowCloudAssistantText: "false",
  }),
);
ok(malformedProviderError instanceof Error, "malformed nested provider value is rejected");

const secret = "sk-should-never-appear-in-errors";
for (const [key, value] of [
  ["apiKey", secret],
  ["voiceSessionId", "session-1"],
  ["voiceProviders", { ...validProviders, apiKey: secret }],
]) {
  const error = capture(() => validateRendererSettingWrite(key, value));
  ok(error instanceof Error, `${key} write is rejected`);
  ok(!error.message.includes(secret), `${key} rejection does not echo secret value`);
}

const ipcSource = fs.readFileSync(path.join(ROOT, "src/main/ipc-handlers.ts"), "utf8");
ok(ipcSource.includes("settingsManager.setFromRenderer(key, value)"), "generic settings IPC uses validated renderer boundary");
ok(!ipcSource.includes("value as any"), "generic settings IPC no longer coerces arbitrary values");
ok(ipcSource.includes("VOICE_CLOUD_TTS_ENABLED_UPDATE"), "cloud TTS rollout has a dedicated validated IPC boundary");
ok(ipcSource.includes('typeof enabled !== "boolean"'), "cloud TTS rollout IPC accepts only an explicit boolean");

report("settings-write-policy");
