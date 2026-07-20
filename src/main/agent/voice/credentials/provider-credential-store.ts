import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import type { Encryptor } from "../../secrets/encryptor";
import {
  validateProviderEndpoint,
  validateProviderIdentifier,
  validateProviderRegion,
} from "../../../../shared/voice-provider-settings";
import type {
  CredentialProviderKind,
  CreateVoiceCredentialProfileInput,
  UpdateVoiceCredentialProfileInput,
  VoiceCredentialProfileMetadata,
  VoiceCredentialValidationReason,
  VoiceCredentialValidationResult,
  VoiceCredentialValidator,
} from "./profile-types";

const METADATA_VERSION = 1;
const MAX_PROFILES = 32;
const MAX_CREDENTIAL_LENGTH = 8_192;
const LABEL_RE = /^[^\u0000-\u001f\u007f]{1,80}$/;

interface PersistedProfile extends Omit<VoiceCredentialProfileMetadata, "configured"> {
  secretRef: string;
}

interface PersistedProfileDocument {
  version: typeof METADATA_VERSION;
  profiles: PersistedProfile[];
}

export interface VoiceCredentialStoreOptions {
  now?: () => number;
  idFactory?: () => string;
  onProfileDeleted?: (profileId: string) => void;
}

export class VoiceCredentialStoreError extends Error {
  constructor(
    readonly code:
      | "invalid-input"
      | "not-found"
      | "encryption-unavailable"
      | "storage-corrupt"
      | "limit-reached",
    message: string,
  ) {
    super(message);
    this.name = "VoiceCredentialStoreError";
  }
}

export class ProviderCredentialStore {
  private readonly metadataPath: string;
  private readonly secretsDir: string;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly onProfileDeleted?: (profileId: string) => void;
  private readonly credentialCache = new Map<string, string>();
  private profiles: PersistedProfile[];

  constructor(
    private readonly encryptor: Encryptor,
    rootDir: string,
    options: VoiceCredentialStoreOptions = {},
  ) {
    this.metadataPath = path.join(rootDir, "profiles.json");
    this.secretsDir = path.join(rootDir, "secrets");
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.onProfileDeleted = options.onProfileDeleted;
    fs.mkdirSync(this.secretsDir, { recursive: true });
    this.profiles = this.loadMetadata();
  }

  listProfiles(): VoiceCredentialProfileMetadata[] {
    return this.profiles.map((profile) => this.redact(profile));
  }

  isEncryptionAvailable(): boolean {
    return this.encryptor.isAvailable();
  }

  getProfile(profileId: string): VoiceCredentialProfileMetadata | null {
    const safeId = validateProviderIdentifier(profileId, "profileId");
    const profile = this.profiles.find((candidate) => candidate.profileId === safeId);
    return profile ? this.redact(profile) : null;
  }

  createProfile(
    input: CreateVoiceCredentialProfileInput,
  ): VoiceCredentialProfileMetadata {
    this.requireEncryption();
    if (this.profiles.length >= MAX_PROFILES) {
      throw new VoiceCredentialStoreError(
        "limit-reached",
        `Voice credential profile limit of ${MAX_PROFILES} reached`,
      );
    }
    const profileId = validateProviderIdentifier(this.idFactory(), "profileId");
    if (this.profiles.some((profile) => profile.profileId === profileId)) {
      throw new VoiceCredentialStoreError("invalid-input", "Profile id collision");
    }
    const secretRef = validateProviderIdentifier(this.idFactory(), "secretRef");
    const normalized = this.normalizeCreate(input);
    const timestamp = this.now();
    const profile: PersistedProfile = {
      profileId,
      providerId: normalized.providerId,
      kinds: normalized.kinds,
      label: normalized.label,
      endpoint: normalized.endpoint,
      region: normalized.region,
      credentialRevision: 1,
      validationStatus: "untested",
      createdAtMs: timestamp,
      updatedAtMs: timestamp,
      secretRef,
    };

    this.writeEncryptedCredential(secretRef, normalized.credential);
    try {
      this.profiles.push(profile);
      this.persistMetadata();
    } catch (error) {
      this.profiles = this.profiles.filter((candidate) => candidate !== profile);
      this.removeSecret(secretRef);
      throw error;
    }
    this.credentialCache.set(profileId, normalized.credential);
    return this.redact(profile);
  }

  updateProfile(
    profileId: string,
    update: UpdateVoiceCredentialProfileInput,
  ): VoiceCredentialProfileMetadata {
    const profile = this.requireProfile(profileId);
    const input = objectRecord(update, "profile update");
    const allowed = new Set(["kinds", "label", "endpoint", "region"]);
    for (const key of Object.keys(input)) {
      if (!allowed.has(key)) {
        throw new VoiceCredentialStoreError(
          "invalid-input",
          `Unsupported profile update field '${key}'`,
        );
      }
    }
    if (update.kinds !== undefined) profile.kinds = validateKinds(update.kinds);
    if (update.label !== undefined) profile.label = validateLabel(update.label);
    if (update.endpoint !== undefined) {
      profile.endpoint = update.endpoint === null
        ? undefined
        : validateProviderEndpoint(update.endpoint);
    }
    if (update.region !== undefined) {
      profile.region = update.region === null
        ? undefined
        : validateProviderRegion(update.region);
    }
    profile.updatedAtMs = this.now();
    this.persistMetadata();
    return this.redact(profile);
  }

  rotateCredential(
    profileId: string,
    credential: unknown,
  ): VoiceCredentialProfileMetadata {
    this.requireEncryption();
    const profile = this.requireProfile(profileId);
    const normalized = validateCredential(credential);
    this.writeEncryptedCredential(profile.secretRef, normalized);
    profile.credentialRevision += 1;
    profile.validationStatus = "untested";
    delete profile.validationReason;
    delete profile.lastValidatedAtMs;
    profile.updatedAtMs = this.now();
    this.credentialCache.set(profile.profileId, normalized);
    this.persistMetadata();
    return this.redact(profile);
  }

  getCredential(profileId: string): string {
    this.requireEncryption();
    const profile = this.requireProfile(profileId);
    const cached = this.credentialCache.get(profile.profileId);
    if (cached !== undefined) return cached;
    const secretPath = this.secretPath(profile.secretRef);
    if (!fs.existsSync(secretPath)) {
      throw new VoiceCredentialStoreError("storage-corrupt", "Encrypted credential is missing");
    }
    try {
      const encrypted = fs.readFileSync(secretPath, "utf8");
      const decoded = JSON.parse(this.encryptor.decryptFromString(encrypted)) as {
        credential?: unknown;
      };
      const credential = validateCredential(decoded.credential);
      this.credentialCache.set(profile.profileId, credential);
      return credential;
    } catch (error) {
      if (error instanceof VoiceCredentialStoreError) throw error;
      throw new VoiceCredentialStoreError(
        "storage-corrupt",
        "Encrypted credential cannot be decrypted",
      );
    }
  }

  async validateProfile(
    profileId: string,
    validator: VoiceCredentialValidator,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<VoiceCredentialProfileMetadata> {
    const profile = this.requireProfile(profileId);
    let result: VoiceCredentialValidationResult;
    try {
      result = await validator(this.redact(profile), this.getCredential(profileId), signal);
      result = normalizeValidationResult(result);
    } catch {
      result = { ok: false, reason: "provider" };
    }
    profile.validationStatus = result.ok ? "valid" : "invalid";
    profile.validationReason = result.ok ? undefined : result.reason ?? "provider";
    profile.lastValidatedAtMs = this.now();
    profile.updatedAtMs = profile.lastValidatedAtMs;
    this.persistMetadata();
    return this.redact(profile);
  }

  deleteProfile(profileId: string): boolean {
    const profile = this.requireProfile(profileId);
    this.credentialCache.delete(profile.profileId);
    this.profiles = this.profiles.filter(
      (candidate) => candidate.profileId !== profile.profileId,
    );
    this.persistMetadata();
    this.removeSecret(profile.secretRef);
    this.onProfileDeleted?.(profile.profileId);
    return true;
  }

  clearCredentialCache(profileId?: string): void {
    if (profileId === undefined) this.credentialCache.clear();
    else this.credentialCache.delete(validateProviderIdentifier(profileId, "profileId"));
  }

  private requireEncryption(): void {
    if (!this.encryptor.isAvailable()) {
      throw new VoiceCredentialStoreError(
        "encryption-unavailable",
        "OS encryption unavailable; refusing plaintext credential persistence",
      );
    }
  }

  private normalizeCreate(input: CreateVoiceCredentialProfileInput) {
    const record = objectRecord(input, "profile");
    const allowed = new Set([
      "providerId",
      "kinds",
      "label",
      "endpoint",
      "region",
      "credential",
    ]);
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) {
        throw new VoiceCredentialStoreError(
          "invalid-input",
          `Unsupported profile field '${key}'`,
        );
      }
    }
    return {
      providerId: validateProviderIdentifier(input.providerId, "providerId"),
      kinds: validateKinds(input.kinds),
      label: validateLabel(input.label),
      endpoint: input.endpoint === undefined
        ? undefined
        : validateProviderEndpoint(input.endpoint),
      region: input.region === undefined
        ? undefined
        : validateProviderRegion(input.region),
      credential: validateCredential(input.credential),
    };
  }

  private requireProfile(profileId: string): PersistedProfile {
    const safeId = validateProviderIdentifier(profileId, "profileId");
    const profile = this.profiles.find((candidate) => candidate.profileId === safeId);
    if (!profile) {
      throw new VoiceCredentialStoreError("not-found", "Voice credential profile not found");
    }
    return profile;
  }

  private redact(profile: PersistedProfile): VoiceCredentialProfileMetadata {
    return {
      profileId: profile.profileId,
      providerId: profile.providerId,
      kinds: [...profile.kinds],
      label: profile.label,
      endpoint: profile.endpoint,
      region: profile.region,
      configured: true,
      credentialRevision: profile.credentialRevision,
      validationStatus: profile.validationStatus,
      validationReason: profile.validationReason,
      lastValidatedAtMs: profile.lastValidatedAtMs,
      createdAtMs: profile.createdAtMs,
      updatedAtMs: profile.updatedAtMs,
    };
  }

  private loadMetadata(): PersistedProfile[] {
    if (!fs.existsSync(this.metadataPath)) return [];
    try {
      const document = JSON.parse(fs.readFileSync(this.metadataPath, "utf8")) as PersistedProfileDocument;
      if (document.version !== METADATA_VERSION || !Array.isArray(document.profiles)) {
        throw new Error("unsupported metadata document");
      }
      return document.profiles.map((profile) => validatePersistedProfile(profile));
    } catch {
      throw new VoiceCredentialStoreError(
        "storage-corrupt",
        "Voice credential profile metadata is corrupt",
      );
    }
  }

  private persistMetadata(): void {
    const document: PersistedProfileDocument = {
      version: METADATA_VERSION,
      profiles: this.profiles,
    };
    const tempPath = `${this.metadataPath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(document, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tempPath, this.metadataPath);
  }

  private writeEncryptedCredential(secretRef: string, credential: string): void {
    const encrypted = this.encryptor.encryptToString(JSON.stringify({ credential }));
    const finalPath = this.secretPath(secretRef);
    const tempPath = `${finalPath}.tmp`;
    fs.writeFileSync(tempPath, encrypted, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tempPath, finalPath);
  }

  private removeSecret(secretRef: string): void {
    try {
      fs.unlinkSync(this.secretPath(secretRef));
    } catch {
      // Missing ciphertext is already equivalent to deletion.
    }
  }

  private secretPath(secretRef: string): string {
    const safeRef = validateProviderIdentifier(secretRef, "secretRef");
    return path.join(this.secretsDir, `${safeRef}.enc`);
  }
}

function objectRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new VoiceCredentialStoreError("invalid-input", `${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function validateKinds(value: unknown): CredentialProviderKind[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) {
    throw new VoiceCredentialStoreError("invalid-input", "Profile kinds must contain STT, TTS, or LLM");
  }
  const unique = [...new Set(value)];
  if (
    unique.length !== value.length ||
    unique.some((kind) => kind !== "stt" && kind !== "tts" && kind !== "llm")
  ) {
    throw new VoiceCredentialStoreError("invalid-input", "Profile kinds contain an unsupported value");
  }
  return unique as CredentialProviderKind[];
}

function validateLabel(value: unknown): string {
  if (typeof value !== "string" || value !== value.trim() || !LABEL_RE.test(value)) {
    throw new VoiceCredentialStoreError(
      "invalid-input",
      "Profile label must be 1-80 printable characters without surrounding whitespace",
    );
  }
  return value;
}

function validateCredential(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > MAX_CREDENTIAL_LENGTH ||
    /[\u0000\r\n]/.test(value)
  ) {
    throw new VoiceCredentialStoreError(
      "invalid-input",
      "Credential must be a bounded single-line secret",
    );
  }
  return value;
}

function normalizeValidationResult(value: unknown): VoiceCredentialValidationResult {
  const input = objectRecord(value, "validation result");
  if (typeof input.ok !== "boolean") {
    throw new VoiceCredentialStoreError("invalid-input", "Validation result must contain ok");
  }
  const allowedReasons = new Set<VoiceCredentialValidationReason>([
    "authentication",
    "network",
    "configuration",
    "provider",
  ]);
  const reason = input.reason;
  if (reason !== undefined && !allowedReasons.has(reason as VoiceCredentialValidationReason)) {
    throw new VoiceCredentialStoreError("invalid-input", "Validation result reason is unsupported");
  }
  return {
    ok: input.ok,
    reason: input.ok ? undefined : (reason as VoiceCredentialValidationReason | undefined),
  };
}

function validatePersistedProfile(value: unknown): PersistedProfile {
  const input = objectRecord(value, "persisted profile") as Partial<PersistedProfile>;
  const statuses = new Set(["untested", "valid", "invalid"]);
  const reasons = new Set<VoiceCredentialValidationReason>([
    "authentication",
    "network",
    "configuration",
    "provider",
  ]);
  if (
    typeof input.createdAtMs !== "number" ||
    typeof input.updatedAtMs !== "number" ||
    typeof input.credentialRevision !== "number" ||
    input.credentialRevision < 1 ||
    !statuses.has(input.validationStatus ?? "") ||
    (input.validationReason !== undefined && !reasons.has(input.validationReason)) ||
    (input.lastValidatedAtMs !== undefined &&
      typeof input.lastValidatedAtMs !== "number")
  ) {
    throw new VoiceCredentialStoreError("storage-corrupt", "Persisted profile metadata is invalid");
  }
  return {
    profileId: validateProviderIdentifier(input.profileId, "profileId"),
    providerId: validateProviderIdentifier(input.providerId, "providerId"),
    kinds: validateKinds(input.kinds),
    label: validateLabel(input.label),
    endpoint: input.endpoint === undefined ? undefined : validateProviderEndpoint(input.endpoint),
    region: input.region === undefined ? undefined : validateProviderRegion(input.region),
    credentialRevision: input.credentialRevision,
    validationStatus: input.validationStatus!,
    validationReason: input.validationReason,
    lastValidatedAtMs: input.lastValidatedAtMs,
    createdAtMs: input.createdAtMs,
    updatedAtMs: input.updatedAtMs,
    secretRef: validateProviderIdentifier(input.secretRef, "secretRef"),
  };
}
