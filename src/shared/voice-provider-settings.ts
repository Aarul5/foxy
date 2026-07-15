export type ProviderPreference = "local" | "cloud" | "auto";

export interface VoiceProviderSettings {
  sttPreference: ProviderPreference;
  ttsPreference: ProviderPreference;
  localSttId: string;
  localTtsId: string;
  cloudSttProfileId?: string;
  cloudTtsProfileId?: string;
  allowCloudMicrophoneAudio: boolean;
  allowCloudAssistantText: boolean;
  allowAutomaticLocalFallback: boolean;
  allowAutomaticCloudFallback: boolean;
  preferredLanguage: string;
  preferredVoiceByProvider: Record<string, string>;
}

export const LOCAL_WHISPER_BATCH_PROVIDER_ID = "local-whisper-batch";
export const LOCAL_KOKORO_PROVIDER_ID = "local-kokoro";
export const DEFAULT_VOICE_LANGUAGE = "en-US";
export const DEFAULT_KOKORO_VOICE = "af_bella";

const PROVIDER_SETTING_KEYS = new Set([
  "sttPreference",
  "ttsPreference",
  "localSttId",
  "localTtsId",
  "cloudSttProfileId",
  "cloudTtsProfileId",
  "allowCloudMicrophoneAudio",
  "allowCloudAssistantText",
  "allowAutomaticLocalFallback",
  "allowAutomaticCloudFallback",
  "preferredLanguage",
  "preferredVoiceByProvider",
]);
const RESERVED_IDENTIFIERS = new Set(["__proto__", "constructor", "prototype"]);
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REGION_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;

export class VoiceProviderSettingsValidationError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(`Invalid voice provider setting '${field}': ${message}`);
    this.name = "VoiceProviderSettingsValidationError";
  }
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function isValidProviderIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value === value.trim() &&
    IDENTIFIER_RE.test(value) &&
    !value.includes("..") &&
    !RESERVED_IDENTIFIERS.has(value.toLowerCase())
  );
}

export function validateProviderIdentifier(
  value: unknown,
  field = "identifier",
): string {
  if (!isValidProviderIdentifier(value)) {
    throw new VoiceProviderSettingsValidationError(
      field,
      "must be a bounded identifier without whitespace or path traversal",
    );
  }
  return value;
}

export function validateLocaleTag(value: unknown): string {
  if (typeof value !== "string" || value.length > 35) {
    throw new VoiceProviderSettingsValidationError(
      "preferredLanguage",
      "must be a BCP 47 locale tag",
    );
  }
  try {
    const canonical = Intl.getCanonicalLocales(value);
    if (canonical.length !== 1) throw new Error("invalid locale");
    return canonical[0];
  } catch {
    throw new VoiceProviderSettingsValidationError(
      "preferredLanguage",
      "must be a BCP 47 locale tag",
    );
  }
}

export function validateProviderRegion(value: unknown): string {
  if (typeof value !== "string" || !REGION_RE.test(value)) {
    throw new VoiceProviderSettingsValidationError(
      "region",
      "must be a bounded deployment region identifier",
    );
  }
  return value;
}

export function validateProviderEndpoint(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) {
    throw new VoiceProviderSettingsValidationError(
      "endpoint",
      "must be an HTTPS URL",
    );
  }
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error("unsafe endpoint");
    }
    return parsed.toString();
  } catch {
    throw new VoiceProviderSettingsValidationError(
      "endpoint",
      "must be HTTPS and contain no credentials, query, or fragment",
    );
  }
}

function preference(value: unknown, field: string): ProviderPreference {
  if (value === "local" || value === "cloud" || value === "auto") return value;
  throw new VoiceProviderSettingsValidationError(
    field,
    "must be local, cloud, or auto",
  );
}

function requiredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new VoiceProviderSettingsValidationError(field, "must be boolean");
  }
  return value;
}

function optionalIdentifier(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return validateProviderIdentifier(value, field);
}

function preferredVoices(value: unknown): Record<string, string> {
  const input = objectRecord(value);
  if (!input || Object.keys(input).length > 32) {
    throw new VoiceProviderSettingsValidationError(
      "preferredVoiceByProvider",
      "must be an object with at most 32 entries",
    );
  }
  const result: Record<string, string> = {};
  for (const [providerId, voiceId] of Object.entries(input)) {
    const provider = validateProviderIdentifier(
      providerId,
      "preferredVoiceByProvider.providerId",
    );
    result[provider] = validateProviderIdentifier(
      voiceId,
      "preferredVoiceByProvider.voiceId",
    );
  }
  return result;
}

export function defaultVoiceProviderSettings(
  legacyKokoroVoice = DEFAULT_KOKORO_VOICE,
): VoiceProviderSettings {
  const voice = isValidProviderIdentifier(legacyKokoroVoice)
    ? legacyKokoroVoice
    : DEFAULT_KOKORO_VOICE;
  return {
    sttPreference: "local",
    ttsPreference: "local",
    localSttId: LOCAL_WHISPER_BATCH_PROVIDER_ID,
    localTtsId: LOCAL_KOKORO_PROVIDER_ID,
    allowCloudMicrophoneAudio: false,
    allowCloudAssistantText: false,
    allowAutomaticLocalFallback: true,
    allowAutomaticCloudFallback: false,
    preferredLanguage: DEFAULT_VOICE_LANGUAGE,
    preferredVoiceByProvider: {
      [LOCAL_KOKORO_PROVIDER_ID]: voice,
    },
  };
}

export function validateVoiceProviderSettings(
  value: unknown,
): VoiceProviderSettings {
  const input = objectRecord(value);
  if (!input) {
    throw new VoiceProviderSettingsValidationError("voiceProviders", "must be an object");
  }
  for (const key of Object.keys(input)) {
    if (!PROVIDER_SETTING_KEYS.has(key)) {
      throw new VoiceProviderSettingsValidationError(
        key,
        "is not an allowed provider setting",
      );
    }
  }
  return {
    sttPreference: preference(input.sttPreference, "sttPreference"),
    ttsPreference: preference(input.ttsPreference, "ttsPreference"),
    localSttId: validateProviderIdentifier(input.localSttId, "localSttId"),
    localTtsId: validateProviderIdentifier(input.localTtsId, "localTtsId"),
    cloudSttProfileId: optionalIdentifier(
      input.cloudSttProfileId,
      "cloudSttProfileId",
    ),
    cloudTtsProfileId: optionalIdentifier(
      input.cloudTtsProfileId,
      "cloudTtsProfileId",
    ),
    allowCloudMicrophoneAudio: requiredBoolean(
      input.allowCloudMicrophoneAudio,
      "allowCloudMicrophoneAudio",
    ),
    allowCloudAssistantText: requiredBoolean(
      input.allowCloudAssistantText,
      "allowCloudAssistantText",
    ),
    allowAutomaticLocalFallback: requiredBoolean(
      input.allowAutomaticLocalFallback,
      "allowAutomaticLocalFallback",
    ),
    allowAutomaticCloudFallback: requiredBoolean(
      input.allowAutomaticCloudFallback,
      "allowAutomaticCloudFallback",
    ),
    preferredLanguage: validateLocaleTag(input.preferredLanguage),
    preferredVoiceByProvider: preferredVoices(
      input.preferredVoiceByProvider,
    ),
  };
}

/** Lenient disk migration: preserve valid values, default invalid/missing ones safely. */
export function migrateVoiceProviderSettings(
  value: unknown,
  legacyKokoroVoice = DEFAULT_KOKORO_VOICE,
): VoiceProviderSettings {
  const defaults = defaultVoiceProviderSettings(legacyKokoroVoice);
  const input = objectRecord(value);
  if (!input) return defaults;

  const candidate = {
    ...defaults,
    ...Object.fromEntries(
      Object.entries(input).filter(([key]) => PROVIDER_SETTING_KEYS.has(key)),
    ),
    preferredVoiceByProvider: {
      ...defaults.preferredVoiceByProvider,
      ...(objectRecord(input.preferredVoiceByProvider) ?? {}),
    },
  };
  try {
    return validateVoiceProviderSettings(candidate);
  } catch {
    // Migrate each field independently so one corrupt value cannot preserve
    // cloud consent or discard an otherwise valid local preference.
    const result = { ...defaults };
    const safePreference = (field: "sttPreference" | "ttsPreference") => {
      try {
        result[field] = preference(input[field], field);
      } catch {
        /* keep local default */
      }
    };
    safePreference("sttPreference");
    safePreference("ttsPreference");
    for (const field of ["localSttId", "localTtsId"] as const) {
      if (isValidProviderIdentifier(input[field])) result[field] = input[field];
    }
    for (const field of ["cloudSttProfileId", "cloudTtsProfileId"] as const) {
      if (isValidProviderIdentifier(input[field])) result[field] = input[field];
    }
    for (const field of [
      "allowCloudMicrophoneAudio",
      "allowCloudAssistantText",
      "allowAutomaticLocalFallback",
      "allowAutomaticCloudFallback",
    ] as const) {
      if (typeof input[field] === "boolean") result[field] = input[field];
    }
    try {
      result.preferredLanguage = validateLocaleTag(input.preferredLanguage);
    } catch {
      /* keep en-US */
    }
    try {
      result.preferredVoiceByProvider = preferredVoices(
        candidate.preferredVoiceByProvider,
      );
    } catch {
      /* keep legacy Kokoro mapping only */
    }
    return result;
  }
}

export function withLocalKokoroVoice(
  settings: VoiceProviderSettings,
  voiceId: string,
): VoiceProviderSettings {
  return {
    ...settings,
    preferredVoiceByProvider: {
      ...settings.preferredVoiceByProvider,
      [LOCAL_KOKORO_PROVIDER_ID]: validateProviderIdentifier(
        voiceId,
        "voiceTtsVoice",
      ),
    },
  };
}

export function resetVoiceProviderSettings(
  legacyKokoroVoice = DEFAULT_KOKORO_VOICE,
): VoiceProviderSettings {
  return defaultVoiceProviderSettings(legacyKokoroVoice);
}

export function cloneVoiceProviderSettings(
  settings: VoiceProviderSettings,
): VoiceProviderSettings {
  return {
    ...settings,
    preferredVoiceByProvider: { ...settings.preferredVoiceByProvider },
  };
}
