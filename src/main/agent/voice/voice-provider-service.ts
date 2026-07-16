import type { VoiceProviderSettings } from "../../../shared/voice-provider-settings";
import {
  LOCAL_KOKORO_PROVIDER_ID,
  LOCAL_WHISPER_BATCH_PROVIDER_ID,
  validateVoiceProviderSettings,
} from "../../../shared/voice-provider-settings";
import type {
  CreateVoiceCredentialProfileInput,
  UpdateVoiceCredentialProfileInput,
  VoiceCredentialProfileMetadata,
  VoiceCredentialValidator,
} from "./credentials";
import { ProviderCredentialStore } from "./credentials";
import type {
  VoiceProviderCapabilities,
  VoiceProviderHealth,
} from "./providers/types";
import {
  GEMINI_STREAMING_TTS_PROVIDER_ID,
  GEMINI_TTS_VOICES,
} from "./providers/tts/cloud/gemini-streaming-tts";

export interface VoiceProviderSettingsAdapter {
  get(): VoiceProviderSettings;
  set(settings: VoiceProviderSettings): void;
  reset(): VoiceProviderSettings;
}

export interface ActiveVoiceProviderStatus {
  kind: "stt" | "tts";
  providerId: string;
  locality: "local" | "cloud";
  degraded: boolean;
  reason?: string;
}

export interface VoiceProviderPublicStatus {
  settings: VoiceProviderSettings;
  profiles: VoiceCredentialProfileMetadata[];
  encryptionAvailable: boolean;
  capabilities: VoiceProviderCapabilities[];
  health: VoiceProviderHealth[];
  active: ActiveVoiceProviderStatus[];
}

export interface VoiceProfileTestResult {
  ok: boolean;
  profile?: VoiceCredentialProfileMetadata;
  error?: string;
}

const INSTALLED_CAPABILITIES: VoiceProviderCapabilities[] = [
  {
    id: LOCAL_WHISPER_BATCH_PROVIDER_ID,
    kind: "stt",
    locality: "local",
    streaming: false,
    cancellable: false,
    languages: ["en-US"],
    sampleRates: [16_000],
    encodings: ["pcm_f32le"],
    partialTranscripts: false,
    wordTimestamps: false,
    supportsResume: false,
  },
  {
    id: LOCAL_KOKORO_PROVIDER_ID,
    kind: "tts",
    locality: "local",
    streaming: true,
    cancellable: true,
    languages: ["en-US", "en-GB"],
    sampleRates: [24_000],
    encodings: ["wav"],
    supportsResume: false,
  },
  {
    id: "openai-realtime-stt",
    kind: "stt",
    locality: "cloud",
    streaming: true,
    cancellable: true,
    languages: ["en", "en-US", "multilingual"],
    sampleRates: [16_000],
    encodings: ["pcm_f32le"],
    partialTranscripts: true,
    wordTimestamps: false,
    supportsResume: false,
  },
  {
    id: "openai-streaming-tts",
    kind: "tts",
    locality: "cloud",
    streaming: true,
    cancellable: true,
    languages: ["en", "en-US", "multilingual"],
    sampleRates: [24_000],
    encodings: ["pcm_s16le"],
    voices: [
      { id: "coral", locale: "multilingual" },
      { id: "marin", locale: "multilingual" },
      { id: "cedar", locale: "multilingual" },
    ],
    supportsResume: false,
  },
  {
    id: GEMINI_STREAMING_TTS_PROVIDER_ID,
    kind: "tts",
    locality: "cloud",
    streaming: true,
    cancellable: true,
    languages: ["en", "en-US", "multilingual"],
    sampleRates: [24_000],
    encodings: ["pcm_s16le"],
    voices: GEMINI_TTS_VOICES.map((voice) => ({ ...voice })),
    supportsResume: false,
  },
];

export class VoiceProviderService {
  private readonly validators = new Map<string, VoiceCredentialValidator>();
  private readonly profileDeletionListeners = new Set<(profileId: string) => void>();

  constructor(
    private readonly credentialStore: ProviderCredentialStore,
    private readonly settings: VoiceProviderSettingsAdapter,
    private readonly now: () => number = Date.now,
  ) {}

  getStatus(): VoiceProviderPublicStatus {
    const settings = this.settings.get();
    const profiles = this.credentialStore.listProfiles();
    return {
      settings,
      profiles,
      encryptionAvailable: this.credentialStore.isEncryptionAvailable(),
      capabilities: INSTALLED_CAPABILITIES.map((capability) => ({ ...capability })),
      health: INSTALLED_CAPABILITIES.map((capability) => ({
        providerId: capability.id,
        kind: capability.kind,
        state: "degraded" as const,
        checkedAtMs: this.now(),
        reason:
          capability.locality === "cloud"
            ? "runtime health is available after selecting and validating a profile"
            : "runtime health is reported by the local provider registry",
      })),
      active: this.activeStatus(settings, profiles),
    };
  }

  updateSettings(value: unknown): VoiceProviderSettings {
    const validated = validateVoiceProviderSettings(value);
    this.validateProfileReferences(validated);
    this.settings.set(validated);
    return this.settings.get();
  }

  resetSettings(): VoiceProviderSettings {
    return this.settings.reset();
  }

  listProfiles(): VoiceCredentialProfileMetadata[] {
    return this.credentialStore.listProfiles();
  }

  createProfile(input: CreateVoiceCredentialProfileInput): VoiceCredentialProfileMetadata {
    return this.credentialStore.createProfile(input);
  }

  updateProfile(
    profileId: string,
    update: UpdateVoiceCredentialProfileInput,
  ): VoiceCredentialProfileMetadata {
    return this.credentialStore.updateProfile(profileId, update);
  }

  rotateCredential(profileId: string, credential: unknown): VoiceCredentialProfileMetadata {
    return this.credentialStore.rotateCredential(profileId, credential);
  }

  async testProfile(
    profileId: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<VoiceProfileTestResult> {
    const profile = this.credentialStore.getProfile(profileId);
    if (!profile) return { ok: false, error: "Voice credential profile not found" };
    const validator = this.validators.get(profile.providerId);
    if (!validator) {
      return {
        ok: false,
        error: "No installed provider adapter can validate this profile yet",
      };
    }
    const validated = await this.credentialStore.validateProfile(
      profileId,
      validator,
      signal,
    );
    return {
      ok: validated.validationStatus === "valid",
      profile: validated,
      error:
        validated.validationStatus === "valid"
          ? undefined
          : `Credential validation failed (${validated.validationReason ?? "provider"})`,
    };
  }

  deleteProfile(profileId: string): boolean {
    const deleted = this.credentialStore.deleteProfile(profileId);
    const current = this.settings.get();
    const next: VoiceProviderSettings = {
      ...current,
      preferredVoiceByProvider: { ...current.preferredVoiceByProvider },
    };
    if (current.cloudSttProfileId === profileId) {
      next.cloudSttProfileId = undefined;
      next.sttPreference = "local";
      next.allowCloudMicrophoneAudio = false;
    }
    if (current.cloudTtsProfileId === profileId) {
      next.cloudTtsProfileId = undefined;
      next.ttsPreference = "local";
      next.allowCloudAssistantText = false;
    }
    this.settings.set(validateVoiceProviderSettings(next));
    for (const listener of this.profileDeletionListeners) listener(profileId);
    return deleted;
  }

  resolveCredential(profileId: string): string {
    return this.credentialStore.getCredential(profileId);
  }

  registerValidator(providerId: string, validator: VoiceCredentialValidator): () => void {
    this.validators.set(providerId, validator);
    return () => {
      if (this.validators.get(providerId) === validator) this.validators.delete(providerId);
    };
  }

  onProfileDeleted(listener: (profileId: string) => void): () => void {
    this.profileDeletionListeners.add(listener);
    return () => this.profileDeletionListeners.delete(listener);
  }

  private validateProfileReferences(settings: VoiceProviderSettings): void {
    const profiles = this.credentialStore.listProfiles();
    const requireProfile = (profileId: string | undefined, kind: "stt" | "tts") => {
      if (profileId === undefined) return;
      const profile = profiles.find((candidate) => candidate.profileId === profileId);
      if (!profile || !profile.kinds.includes(kind)) {
        throw new Error(`Selected cloud ${kind.toUpperCase()} profile is unavailable`);
      }
    };
    requireProfile(settings.cloudSttProfileId, "stt");
    requireProfile(settings.cloudTtsProfileId, "tts");
    if (
      settings.sttPreference === "cloud" &&
      (!settings.cloudSttProfileId || !settings.allowCloudMicrophoneAudio)
    ) {
      throw new Error("Cloud STT requires a profile and microphone-audio consent");
    }
    if (
      settings.ttsPreference === "cloud" &&
      (!settings.cloudTtsProfileId || !settings.allowCloudAssistantText)
    ) {
      throw new Error("Cloud TTS requires a profile and assistant-text consent");
    }
  }

  private activeStatus(
    settings: VoiceProviderSettings,
    profiles: VoiceCredentialProfileMetadata[],
  ): ActiveVoiceProviderStatus[] {
    const leg = (kind: "stt" | "tts"): ActiveVoiceProviderStatus => {
      const preference = kind === "stt" ? settings.sttPreference : settings.ttsPreference;
      const profileId = kind === "stt" ? settings.cloudSttProfileId : settings.cloudTtsProfileId;
      const consent = kind === "stt"
        ? settings.allowCloudMicrophoneAudio
        : settings.allowCloudAssistantText;
      const profile = profiles.find((candidate) => candidate.profileId === profileId);
      if (preference === "cloud" && consent && profile?.kinds.includes(kind)) {
        return {
          kind,
          providerId: profile.providerId,
          locality: "cloud",
          degraded: profile.validationStatus !== "valid",
          reason:
            profile.validationStatus === "valid"
              ? undefined
              : "credential profile is not validated",
        };
      }
      return {
        kind,
        providerId:
          kind === "stt" ? settings.localSttId : settings.localTtsId,
        locality: "local",
        degraded: preference === "cloud",
        reason:
          preference === "cloud"
            ? "cloud selection is ineligible; local policy fallback is active"
            : undefined,
      };
    };
    return [leg("stt"), leg("tts")];
  }
}
