import { app } from "electron";
import * as path from "path";
import { settingsManager } from "../../settings-manager";
import { SafeStorageEncryptor } from "../secrets";
import { ProviderCredentialStore } from "./credentials";
import { VoiceProviderService } from "./voice-provider-service";

let service: VoiceProviderService | null = null;

export function getVoiceProviderService(): VoiceProviderService {
  if (service) return service;
  const store = new ProviderCredentialStore(
    new SafeStorageEncryptor(),
    path.join(app.getPath("userData"), "foxy-voice-credentials"),
  );
  service = new VoiceProviderService(store, {
    get: () => settingsManager.getAll().voiceProviders,
    set: (settings) => settingsManager.set("voiceProviders", settings),
    reset: () => {
      settingsManager.resetVoiceProviders();
      return settingsManager.getAll().voiceProviders;
    },
  });
  return service;
}
