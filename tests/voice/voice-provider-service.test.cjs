const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadTs, ok, eq, report, ROOT } = require("./esbuild-load.cjs");

const { ProviderCredentialStore } = loadTs(
  "src/main/agent/voice/credentials/provider-credential-store.ts",
);
const { VoiceProviderService } = loadTs(
  "src/main/agent/voice/voice-provider-service.ts",
);
const { defaultVoiceProviderSettings } = loadTs(
  "src/shared/voice-provider-settings.ts",
);

class FakeEncryptor {
  isAvailable() { return true; }
  encryptToString(value) { return Buffer.from(value).toString("base64"); }
  decryptFromString(value) { return Buffer.from(value, "base64").toString(); }
}

function capture(fn) {
  try { fn(); return null; } catch (error) { return error; }
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foxy-provider-service-"));
  let id = 0;
  let settings = defaultVoiceProviderSettings();
  const store = new ProviderCredentialStore(new FakeEncryptor(), root, {
    idFactory: () => `generated-${++id}`,
  });
  const service = new VoiceProviderService(store, {
    get: () => ({ ...settings, preferredVoiceByProvider: { ...settings.preferredVoiceByProvider } }),
    set: (next) => { settings = next; },
    reset: () => { settings = defaultVoiceProviderSettings(); return settings; },
  }, () => 5000);

  const initial = service.getStatus();
  eq(initial.active.map((leg) => leg.locality), ["local", "local"], "status starts local/local");
  eq(initial.profiles, [], "status starts with no credential profiles");
  ok(initial.capabilities.some((item) => item.id === "local-whisper-batch"), "status lists local STT capability");
  ok(initial.capabilities.some((item) => item.id === "gemini-streaming-tts"), "status lists Gemini streaming TTS capability");
  ok(!JSON.stringify(initial).includes("credential"), "public status contains no credential values");

  const secret = "service-secret-must-not-render";
  const profile = service.createProfile({
    providerId: "cloud-speech",
    kinds: ["stt", "tts"],
    label: "Cloud speech",
    credential: secret,
  });
  ok(!JSON.stringify(profile).includes(secret), "profile creation response is redacted");

  const cloudWithoutConsent = {
    ...settings,
    sttPreference: "cloud",
    cloudSttProfileId: profile.profileId,
  };
  ok(capture(() => service.updateSettings(cloudWithoutConsent)), "cloud STT without consent is rejected");
  const missingProfile = {
    ...settings,
    sttPreference: "cloud",
    cloudSttProfileId: "missing-profile",
    allowCloudMicrophoneAudio: true,
  };
  ok(capture(() => service.updateSettings(missingProfile)), "missing cloud profile is rejected");

  const selected = service.updateSettings({
    ...settings,
    sttPreference: "cloud",
    ttsPreference: "cloud",
    cloudSttProfileId: profile.profileId,
    cloudTtsProfileId: profile.profileId,
    allowCloudMicrophoneAudio: true,
    allowCloudAssistantText: true,
  });
  eq(selected.sttPreference, "cloud", "dedicated settings update accepts consented cloud STT");
  eq(service.getStatus().active.map((leg) => leg.locality), ["cloud", "cloud"], "status reports selected cloud legs");
  ok(service.getStatus().active.every((leg) => leg.degraded), "untested cloud profile is visibly degraded");

  const unsupported = await service.testProfile(profile.profileId);
  eq(unsupported.ok, false, "profile test fails closed without installed validator");
  ok(!JSON.stringify(unsupported).includes(secret), "unsupported test response contains no secret");

  let validatorSecret = null;
  service.registerValidator("cloud-speech", async (_profile, credential) => {
    validatorSecret = credential;
    return { ok: true };
  });
  const tested = await service.testProfile(profile.profileId);
  eq(tested.ok, true, "registered provider validator can validate profile");
  eq(validatorSecret, secret, "secret is available only inside main-process validator");
  ok(!JSON.stringify(tested).includes(secret), "test response remains redacted");

  const rotated = service.rotateCredential(profile.profileId, "rotated-service-secret");
  eq(rotated.credentialRevision, 2, "dedicated rotation increments revision");
  ok(!JSON.stringify(rotated).includes("rotated-service-secret"), "rotation response is redacted");

  const deletedIds = [];
  service.onProfileDeleted((profileId) => deletedIds.push(profileId));
  ok(service.deleteProfile(profile.profileId), "profile deletion succeeds");
  eq(settings.sttPreference, "local", "deleting selected profile restores local STT");
  eq(settings.ttsPreference, "local", "deleting selected profile restores local TTS");
  eq(settings.allowCloudMicrophoneAudio, false, "deleting selected profile revokes microphone consent");
  eq(settings.allowCloudAssistantText, false, "deleting selected profile revokes assistant-text consent");
  eq(deletedIds, [profile.profileId], "profile deletion notifies active-selection consumers");

  const malformed = { ...settings, apiKey: secret };
  const malformedError = capture(() => service.updateSettings(malformed));
  ok(malformedError instanceof Error, "dedicated settings update rejects credential-like field");
  ok(!malformedError.message.includes(secret), "settings rejection does not echo secret");

  const preload = fs.readFileSync(path.join(ROOT, "src/preload.ts"), "utf8");
  ok(preload.includes("voiceProfileCreate"), "preload exposes dedicated profile creation");
  ok(preload.includes("voiceProviderUpdateSettings"), "preload exposes dedicated policy update");
  ok(!preload.includes("resolveCredential"), "preload exposes no credential read-back");
  const ipc = fs.readFileSync(path.join(ROOT, "src/main/ipc-handlers.ts"), "utf8");
  ok(ipc.includes("safeVoiceProviderIpc"), "provider IPC uses a redacted error boundary");
  ok(!ipc.includes("getCredential(profileId"), "IPC handlers expose no raw credential resolver");

  fs.rmSync(root, { recursive: true, force: true });
  report("voice-provider-service");
})();
