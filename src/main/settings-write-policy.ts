import type { AppSettings } from "../shared/types";
import {
  validateProviderIdentifier,
  validateVoiceProviderSettings,
} from "../shared/voice-provider-settings";

export type RendererMutableSettingKey =
  | "voiceWakeEnabled"
  | "greetingEnabled"
  | "voiceTtsVoice"
  | "voiceTtsSpeed"
  | "voiceProviders";

export interface ValidatedRendererSettingWrite<
  K extends RendererMutableSettingKey = RendererMutableSettingKey,
> {
  key: K;
  value: AppSettings[K];
}

export class SettingsWriteValidationError extends Error {
  constructor(readonly key: string, message: string) {
    super(`Rejected renderer setting '${key}': ${message}`);
    this.name = "SettingsWriteValidationError";
  }
}

export function validateRendererSettingWrite(
  key: unknown,
  value: unknown,
): ValidatedRendererSettingWrite {
  if (typeof key !== "string") {
    throw new SettingsWriteValidationError("unknown", "key must be a string");
  }
  switch (key) {
    case "voiceWakeEnabled":
    case "greetingEnabled":
      if (typeof value !== "boolean") {
        throw new SettingsWriteValidationError(key, "value must be boolean");
      }
      return { key, value } as ValidatedRendererSettingWrite;
    case "voiceTtsVoice":
      return {
        key,
        value: validateProviderIdentifier(value, "voiceTtsVoice"),
      } as ValidatedRendererSettingWrite;
    case "voiceTtsSpeed":
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0.8 ||
        value > 1.3
      ) {
        throw new SettingsWriteValidationError(
          key,
          "value must be a finite number from 0.8 through 1.3",
        );
      }
      return { key, value } as ValidatedRendererSettingWrite;
    case "voiceProviders":
      return {
        key,
        value: validateVoiceProviderSettings(value),
      } as ValidatedRendererSettingWrite;
    default:
      // The generic settings channel is deliberately narrow. Credential and
      // connector writes require dedicated privileged handlers.
      throw new SettingsWriteValidationError(
        key,
        "key is not writable through generic settings IPC",
      );
  }
}
