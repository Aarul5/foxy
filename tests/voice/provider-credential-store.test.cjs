const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");

const {
  ProviderCredentialStore,
  VoiceCredentialStoreError,
} = loadTs("src/main/agent/voice/credentials/provider-credential-store.ts");

class FakeEncryptor {
  constructor(available = true) {
    this.available = available;
    this.encryptCalls = 0;
    this.decryptCalls = 0;
  }
  isAvailable() {
    return this.available;
  }
  encryptToString(plain) {
    this.encryptCalls += 1;
    return Buffer.from(`cipher:${plain}`, "utf8").toString("base64");
  }
  decryptFromString(payload) {
    this.decryptCalls += 1;
    const decoded = Buffer.from(payload, "base64").toString("utf8");
    if (!decoded.startsWith("cipher:")) throw new Error("bad cipher");
    return decoded.slice("cipher:".length);
  }
}

function capture(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

function sequentialIds() {
  let index = 0;
  return () => `id-${++index}`;
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foxy-credential-test-"));
  const secret = "api-secret-that-must-not-leak";
  const deleted = [];
  let now = 1000;
  const encryptor = new FakeEncryptor();
  const store = new ProviderCredentialStore(encryptor, root, {
    idFactory: sequentialIds(),
    now: () => ++now,
    onProfileDeleted: (profileId) => deleted.push(profileId),
  });

  const created = store.createProfile({
    providerId: "cloud-speech",
    kinds: ["stt", "tts"],
    label: "Primary speech profile",
    endpoint: "https://speech.example.com/v1",
    region: "south-india-1",
    credential: secret,
  });
  eq(created.profileId, "id-1", "profile id is generated internally");
  eq(created.configured, true, "redacted profile reports configured state");
  eq(created.validationStatus, "untested", "new profile starts untested");
  ok(!("credential" in created), "created profile never returns credential");
  ok(!("secretRef" in created), "created profile never returns ciphertext reference");

  const metadataText = fs.readFileSync(path.join(root, "profiles.json"), "utf8");
  ok(!metadataText.includes(secret), "metadata file contains no plaintext credential");
  const secretFiles = fs.readdirSync(path.join(root, "secrets"));
  eq(secretFiles, ["id-2.enc"], "ciphertext is stored separately under generated reference");
  const cipherText = fs.readFileSync(path.join(root, "secrets", secretFiles[0]), "utf8");
  ok(!cipherText.includes(secret), "secret file is encrypted rather than plaintext");
  eq(store.getCredential(created.profileId), secret, "main-process credential resolution decrypts value");
  eq(store.listProfiles().length, 1, "redacted list returns metadata");
  ok(!JSON.stringify(store.listProfiles()).includes(secret), "redacted list contains no credential");

  const updated = store.updateProfile(created.profileId, {
    label: "Speech profile updated",
    kinds: ["stt"],
    endpoint: null,
    region: "india-1",
  });
  eq(updated.label, "Speech profile updated", "metadata update is persisted");
  eq(updated.kinds, ["stt"], "provider kinds can be narrowed");
  ok(!("endpoint" in updated) || updated.endpoint === undefined, "endpoint can be cleared");

  const rotated = store.rotateCredential(created.profileId, "rotated-secret");
  eq(rotated.credentialRevision, 2, "rotation increments credential revision");
  eq(rotated.validationStatus, "untested", "rotation invalidates prior validation");
  eq(store.getCredential(created.profileId), "rotated-secret", "rotated credential replaces cache and ciphertext");

  let validatorCredential = null;
  const valid = await store.validateProfile(
    created.profileId,
    async (profile, credential) => {
      ok(!("secretRef" in profile), "validator receives redacted profile metadata");
      validatorCredential = credential;
      return { ok: true };
    },
  );
  eq(validatorCredential, "rotated-secret", "validator receives credential only in privileged callback");
  eq(valid.validationStatus, "valid", "successful validation is recorded");
  ok(typeof valid.lastValidatedAtMs === "number", "validation time is recorded");

  const invalid = await store.validateProfile(
    created.profileId,
    async () => ({ ok: false, reason: "authentication" }),
  );
  eq(invalid.validationStatus, "invalid", "failed validation is recorded");
  eq(invalid.validationReason, "authentication", "typed failure reason is redacted metadata");

  store.clearCredentialCache(created.profileId);
  const decryptBefore = encryptor.decryptCalls;
  eq(store.getCredential(created.profileId), "rotated-secret", "credential reload succeeds after cache invalidation");
  eq(encryptor.decryptCalls, decryptBefore + 1, "cache clear forces decrypt on next resolution");

  ok(store.deleteProfile(created.profileId), "profile deletion succeeds");
  eq(store.listProfiles(), [], "profile metadata is deleted");
  eq(fs.readdirSync(path.join(root, "secrets")), [], "profile ciphertext is deleted");
  eq(deleted, [created.profileId], "profile deletion invalidation callback fires");
  ok(capture(() => store.getCredential(created.profileId)) instanceof VoiceCredentialStoreError, "deleted credential cannot be resolved");

  const unavailableRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foxy-credential-unavailable-"));
  const unavailable = new ProviderCredentialStore(
    new FakeEncryptor(false),
    unavailableRoot,
    { idFactory: sequentialIds() },
  );
  const unavailableError = capture(() => unavailable.createProfile({
    providerId: "cloud-speech",
    kinds: ["stt"],
    label: "Unavailable encryption",
    credential: secret,
  }));
  eq(unavailableError.code, "encryption-unavailable", "plaintext persistence fails closed without OS encryption");
  ok(!fs.existsSync(path.join(unavailableRoot, "profiles.json")), "failed closed write creates no metadata");
  eq(fs.readdirSync(path.join(unavailableRoot, "secrets")), [], "failed closed write creates no secret file");

  const validationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foxy-credential-validation-"));
  const validationStore = new ProviderCredentialStore(
    new FakeEncryptor(),
    validationRoot,
    { idFactory: sequentialIds() },
  );
  for (const bad of [
    { providerId: "../cloud", kinds: ["stt"], label: "Bad", credential: secret },
    { providerId: "cloud", kinds: [], label: "Bad", credential: secret },
    { providerId: "cloud", kinds: ["stt", "stt"], label: "Bad", credential: secret },
    { providerId: "cloud", kinds: ["tts"], label: " Bad ", credential: secret },
    { providerId: "cloud", kinds: ["tts"], label: "Bad", endpoint: "http://unsafe.example", credential: secret },
    { providerId: "cloud", kinds: ["tts"], label: "Bad", region: "../region", credential: secret },
    { providerId: "cloud", kinds: ["tts"], label: "Bad", credential: "line1\nline2" },
    { providerId: "cloud", kinds: ["tts"], label: "Bad", credential: secret, apiKey: secret },
  ]) {
    const error = capture(() => validationStore.createProfile(bad));
    ok(error instanceof Error, "malformed or credential-like profile field is rejected");
    ok(!error.message.includes(secret), "validation error does not echo secret value");
  }
  ok(capture(() => validationStore.getProfile("../escape")), "profile lookup rejects traversal");

  const persistedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foxy-credential-persisted-"));
  const persistedIds = sequentialIds();
  const persistedEncryptor = new FakeEncryptor();
  const firstStore = new ProviderCredentialStore(persistedEncryptor, persistedRoot, { idFactory: persistedIds });
  const persisted = firstStore.createProfile({
    providerId: "cloud-speech",
    kinds: ["tts"],
    label: "Persisted profile",
    credential: "persisted-secret",
  });
  const reopened = new ProviderCredentialStore(persistedEncryptor, persistedRoot);
  eq(reopened.getProfile(persisted.profileId).label, "Persisted profile", "redacted metadata reloads across store instances");
  eq(reopened.getCredential(persisted.profileId), "persisted-secret", "encrypted credential reloads across store instances");

  for (const dir of [root, unavailableRoot, validationRoot, persistedRoot]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  report("provider-credential-store");
})();
