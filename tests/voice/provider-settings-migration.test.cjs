const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");

const {
  DEFAULT_KOKORO_VOICE,
  DEFAULT_VOICE_LANGUAGE,
  LOCAL_KOKORO_PROVIDER_ID,
  LOCAL_WHISPER_BATCH_PROVIDER_ID,
  cloneVoiceProviderSettings,
  defaultVoiceProviderSettings,
  migrateVoiceProviderSettings,
  resetVoiceProviderSettings,
  validateProviderEndpoint,
  validateProviderRegion,
  validateVoiceProviderSettings,
  withLocalKokoroVoice,
} = loadTs("src/shared/voice-provider-settings.ts");

function rejects(fn, message) {
  try {
    fn();
    ok(false, message);
  } catch {
    ok(true, message);
  }
}

const defaults = defaultVoiceProviderSettings();
eq(defaults.sttPreference, "local", "STT defaults local");
eq(defaults.ttsPreference, "local", "TTS defaults local");
eq(defaults.localSttId, LOCAL_WHISPER_BATCH_PROVIDER_ID, "Whisper is the local STT default");
eq(defaults.localTtsId, LOCAL_KOKORO_PROVIDER_ID, "Kokoro is the local TTS default");
eq(defaults.allowCloudMicrophoneAudio, false, "cloud microphone consent defaults off");
eq(defaults.allowCloudAssistantText, false, "cloud assistant-text consent defaults off");
eq(defaults.allowAutomaticLocalFallback, true, "local fallback defaults on");
eq(defaults.allowAutomaticCloudFallback, false, "cloud fallback defaults off");
eq(defaults.preferredLanguage, DEFAULT_VOICE_LANGUAGE, "language defaults to en-US");
eq(defaults.preferredVoiceByProvider[LOCAL_KOKORO_PROVIDER_ID], DEFAULT_KOKORO_VOICE, "Kokoro gets the default voice");

const legacy = migrateVoiceProviderSettings(undefined, "bf_emma");
eq(legacy.preferredVoiceByProvider[LOCAL_KOKORO_PROVIDER_ID], "bf_emma", "legacy Kokoro voice migrates into provider map");

const configured = migrateVoiceProviderSettings(
  {
    ...defaults,
    sttPreference: "cloud",
    ttsPreference: "auto",
    cloudSttProfileId: "openai-stt-primary",
    cloudTtsProfileId: "azure-tts-west",
    allowCloudMicrophoneAudio: true,
    allowCloudAssistantText: true,
    preferredLanguage: "en-gb",
    preferredVoiceByProvider: { "cloud-tts": "voice-1" },
  },
  "am_michael",
);
eq(configured.sttPreference, "cloud", "valid cloud STT preference is preserved");
eq(configured.ttsPreference, "auto", "valid auto TTS preference is preserved");
eq(configured.cloudSttProfileId, "openai-stt-primary", "valid cloud STT profile is preserved");
eq(configured.preferredLanguage, "en-GB", "locale is canonicalized");
eq(configured.preferredVoiceByProvider[LOCAL_KOKORO_PROVIDER_ID], "am_michael", "legacy local voice remains mapped");
eq(configured.preferredVoiceByProvider["cloud-tts"], "voice-1", "cloud voice mapping is preserved");

const corrupt = migrateVoiceProviderSettings(
  {
    ...defaults,
    sttPreference: "remote",
    localSttId: "../worker",
    cloudSttProfileId: "valid-cloud-profile",
    allowCloudMicrophoneAudio: "true",
    allowCloudAssistantText: 1,
    allowAutomaticLocalFallback: false,
    allowAutomaticCloudFallback: true,
    preferredLanguage: "not_a_locale",
    preferredVoiceByProvider: { "bad/provider": "voice" },
    apiKey: "must-not-migrate",
  },
  "bf_emma",
);
eq(corrupt.sttPreference, "local", "invalid preference falls back local");
eq(corrupt.localSttId, LOCAL_WHISPER_BATCH_PROVIDER_ID, "path-like provider id is discarded");
eq(corrupt.cloudSttProfileId, "valid-cloud-profile", "independent valid field survives corruption");
eq(corrupt.allowCloudMicrophoneAudio, false, "string cannot grant cloud microphone consent");
eq(corrupt.allowCloudAssistantText, false, "number cannot grant cloud text consent");
eq(corrupt.allowAutomaticLocalFallback, false, "valid local fallback choice is preserved");
eq(corrupt.allowAutomaticCloudFallback, true, "valid cloud fallback choice is preserved during migration");
eq(corrupt.preferredLanguage, DEFAULT_VOICE_LANGUAGE, "invalid locale gets safe default");
ok(!("apiKey" in corrupt), "unknown credential-like field is not migrated");
eq(Object.keys(corrupt.preferredVoiceByProvider), [LOCAL_KOKORO_PROVIDER_ID], "invalid voice map falls back to local mapping");

const strictBase = defaultVoiceProviderSettings("af_sarah");
rejects(() => validateVoiceProviderSettings({ ...strictBase, apiKey: "secret-value" }), "strict validation rejects unknown credential fields");
rejects(() => validateVoiceProviderSettings({ ...strictBase, allowCloudMicrophoneAudio: "false" }), "strict validation rejects non-boolean consent");
rejects(() => validateVoiceProviderSettings({ ...strictBase, preferredLanguage: "broken_locale" }), "strict validation rejects invalid locale");
rejects(() => validateVoiceProviderSettings({ ...strictBase, localTtsId: "../kokoro" }), "strict validation rejects traversal identifiers");
rejects(
  () => validateVoiceProviderSettings({
    ...strictBase,
    preferredVoiceByProvider: Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`provider-${index}`, `voice-${index}`]),
    ),
  }),
  "strict validation bounds preferred voice mappings",
);

const updatedVoice = withLocalKokoroVoice(
  {
    ...strictBase,
    preferredVoiceByProvider: {
      ...strictBase.preferredVoiceByProvider,
      "cloud-tts": "cloud-voice",
    },
  },
  "bm_george",
);
eq(updatedVoice.preferredVoiceByProvider[LOCAL_KOKORO_PROVIDER_ID], "bm_george", "legacy voice write updates Kokoro mapping");
eq(updatedVoice.preferredVoiceByProvider["cloud-tts"], "cloud-voice", "legacy voice write preserves other mappings");

const cloned = cloneVoiceProviderSettings(updatedVoice);
cloned.preferredVoiceByProvider[LOCAL_KOKORO_PROVIDER_ID] = "changed";
eq(updatedVoice.preferredVoiceByProvider[LOCAL_KOKORO_PROVIDER_ID], "bm_george", "provider settings clone is deep");

const reset = resetVoiceProviderSettings("bf_emma");
eq(reset.sttPreference, "local", "reset restores local STT");
eq(reset.ttsPreference, "local", "reset restores local TTS");
eq(reset.allowCloudMicrophoneAudio, false, "reset revokes cloud microphone consent");
eq(reset.allowCloudAssistantText, false, "reset revokes cloud assistant-text consent");
eq(reset.allowAutomaticCloudFallback, false, "reset disables automatic cloud fallback");
ok(!("cloudSttProfileId" in reset), "reset clears cloud STT profile");
ok(!("cloudTtsProfileId" in reset), "reset clears cloud TTS profile");

eq(validateProviderEndpoint("https://api.example.com/v1"), "https://api.example.com/v1", "safe HTTPS endpoint is accepted");
rejects(() => validateProviderEndpoint("http://api.example.com"), "HTTP endpoint is rejected");
rejects(() => validateProviderEndpoint("https://user:pass@api.example.com"), "endpoint credentials are rejected");
rejects(() => validateProviderEndpoint("https://api.example.com?api_key=secret"), "endpoint query secrets are rejected");
eq(validateProviderRegion("south-india-1"), "south-india-1", "bounded region is accepted");
rejects(() => validateProviderRegion("../south-india"), "path-like region is rejected");

report("provider-settings-migration");
