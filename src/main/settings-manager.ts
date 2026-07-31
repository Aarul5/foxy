import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import {
  AppSettings,
  DEFAULT_SETTINGS,
  DEFAULT_INTEGRATIONS,
  CliProvider,
} from "../shared/types";
import {
  DEFAULT_VOICE_FEATURE_FLAGS,
  normalizeVoiceFeatureFlags,
} from "../shared/voice-orchestration";
import {
  cloneVoiceProviderSettings,
  defaultVoiceProviderSettings,
  migrateVoiceProviderSettings,
  resetVoiceProviderSettings,
  validateVoiceProviderSettings,
  withLocalKokoroVoice,
} from "../shared/voice-provider-settings";
import { validateRendererSettingWrite } from "./settings-write-policy";
import { migrateVoiceHotkey } from "../shared/voice-hotkey";
import {
  cloneLlmProviderSettings,
  migrateLlmProviderSettings,
  validateLlmProviderSettings,
} from "../shared/llm-provider-settings";

const SETTINGS_FILE = "foxy-settings.json";

class SettingsManager {
  private settings: AppSettings;
  private filePath: string;
  private listeners: Array<(settings: AppSettings) => void> = [];

  constructor() {
    this.filePath = path.join(app.getPath("userData"), SETTINGS_FILE);
    this.settings = this.load();
  }

  private load(): AppSettings {
    try {
      if (fs.existsSync(this.filePath)) {
        const data = fs.readFileSync(this.filePath, "utf-8");
        const raw = JSON.parse(data);
        const merged = { ...DEFAULT_SETTINGS, ...raw };

        // ─── Migration: v1 flat fields → v2 integrations object ───
        this.migrateSettings(merged, raw);

        return merged;
      }
    } catch {
      // Fall through to defaults
    }
    return {
      ...DEFAULT_SETTINGS,
      voiceFeatureFlags: { ...DEFAULT_VOICE_FEATURE_FLAGS },
      voiceProviders: defaultVoiceProviderSettings(
        DEFAULT_SETTINGS.voiceTtsVoice,
      ),
      llmProviders: cloneLlmProviderSettings(DEFAULT_SETTINGS.llmProviders),
    };
  }

  /**
   * Migrate old flat settings fields to the new integrations format.
   * - `claudeIntegration` (boolean) → `integrations["claude-code"].enabled`
   * - `hookInstalled` (boolean) → `integrations["claude-code"].installed`
   */
  private migrateSettings(settings: AppSettings, raw: any): void {
    let migrated = false;

    // Ensure integrations object exists with all providers
    if (!settings.integrations || typeof settings.integrations !== "object") {
      settings.integrations = { ...DEFAULT_INTEGRATIONS };
      migrated = true;
    } else {
      // Backfill any missing providers
      for (const [key, value] of Object.entries(DEFAULT_INTEGRATIONS)) {
        if (!settings.integrations[key]) {
          settings.integrations[key] = { ...value };
          migrated = true;
        }
      }
    }

    // Backfill default hookRuntime if missing (older installs)
    if (!settings.hookRuntime) {
      settings.hookRuntime = "node";
      migrated = true;
    }

    // Reject malformed values and promote existing installations exactly once
    // to the V3-authoritative local path. Cloud audio, actions, and structured
    // tools remain untouched and require their own explicit consent.
    let normalizedVoiceFlags = normalizeVoiceFeatureFlags(
      raw.voiceFeatureFlags,
    );
    if (raw.voiceOrchestrationVersion !== 1) {
      normalizedVoiceFlags = {
        ...normalizedVoiceFlags,
        v3ContinuousMedia: true,
        v3SemanticTurn: true,
        v3ProviderEffects: true,
        eventOrchestration: true,
        audioWorkletCapture: true,
        neuralVad: true,
        streamingStt: true,
        naturalBargeIn: true,
      };
      settings.voiceOrchestrationVersion = 1;
      migrated = true;
    }
    if (
      JSON.stringify(raw.voiceFeatureFlags) !==
      JSON.stringify(normalizedVoiceFlags)
    ) {
      migrated = true;
    }
    settings.voiceFeatureFlags = normalizedVoiceFlags;

    const migratedVoiceHotkey = migrateVoiceHotkey(raw.voiceHotkey);
    if (raw.voiceHotkey !== migratedVoiceHotkey) migrated = true;
    settings.voiceHotkey = migratedVoiceHotkey;

    const migratedVoiceProviders = migrateVoiceProviderSettings(
      raw.voiceProviders,
      typeof raw.voiceTtsVoice === "string"
        ? raw.voiceTtsVoice
        : DEFAULT_SETTINGS.voiceTtsVoice,
    );
    if (
      JSON.stringify(raw.voiceProviders) !==
      JSON.stringify(migratedVoiceProviders)
    ) {
      migrated = true;
    }
    settings.voiceProviders = migratedVoiceProviders;

    const migratedLlmProviders = migrateLlmProviderSettings(raw.llmProviders);
    if (JSON.stringify(raw.llmProviders) !== JSON.stringify(migratedLlmProviders))
      migrated = true;
    settings.llmProviders = migratedLlmProviders;

    // Migrate old flat claudeIntegration / hookInstalled fields
    if ("claudeIntegration" in raw || "hookInstalled" in raw) {
      const claudeEntry = settings.integrations[CliProvider.ClaudeCode];
      if (claudeEntry) {
        if (
          "claudeIntegration" in raw &&
          typeof raw.claudeIntegration === "boolean"
        ) {
          claudeEntry.enabled = raw.claudeIntegration;
        }
        if ("hookInstalled" in raw && typeof raw.hookInstalled === "boolean") {
          claudeEntry.installed = raw.hookInstalled;
        }
      }

      // Remove deprecated fields
      delete (settings as any).claudeIntegration;
      delete (settings as any).hookInstalled;
      migrated = true;
    }

    if (migrated) {
      // Persist the migrated settings immediately
      try {
        fs.writeFileSync(this.filePath, JSON.stringify(settings, null, 2));
        console.log(
          "[SettingsManager] Settings migrated to integrations format",
        );
      } catch {
        // Non-fatal — will save on next explicit write
      }
    }
  }

  private save(): void {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.settings, null, 2));
    } catch (err) {
      console.error("Failed to save settings:", err);
    }
  }

  get<K extends keyof AppSettings>(key: K): AppSettings[K] {
    return this.settings[key];
  }

  set<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
    this.settings[key] = value;
    if (key === "voiceTtsVoice" && typeof value === "string") {
      this.settings.voiceProviders = withLocalKokoroVoice(
        this.settings.voiceProviders,
        value,
      );
    }
    this.save();
    this.listeners.forEach((fn) => fn(this.settings));
  }

  getAll(): AppSettings {
    return {
      ...this.settings,
      voiceFeatureFlags: { ...this.settings.voiceFeatureFlags },
      voiceProviders: cloneVoiceProviderSettings(this.settings.voiceProviders),
      llmProviders: cloneLlmProviderSettings(this.settings.llmProviders),
    };
  }

  setAll(partial: Partial<AppSettings>): void {
    const next = { ...partial };
    if (next.voiceProviders !== undefined) {
      next.voiceProviders = validateVoiceProviderSettings(next.voiceProviders);
    }
    if (next.llmProviders !== undefined) {
      next.llmProviders = validateLlmProviderSettings(next.llmProviders);
    }
    Object.assign(this.settings, next);
    if (typeof next.voiceTtsVoice === "string") {
      this.settings.voiceProviders = withLocalKokoroVoice(
        this.settings.voiceProviders,
        next.voiceTtsVoice,
      );
    }
    this.save();
    this.listeners.forEach((fn) => fn(this.settings));
  }

  setFromRenderer(key: unknown, value: unknown): boolean {
    try {
      const write = validateRendererSettingWrite(key, value);
      this.set(write.key, write.value as never);
      return true;
    } catch (error) {
      console.warn(
        `[SettingsManager] ${error instanceof Error ? error.message : "Rejected renderer setting"}`,
      );
      return false;
    }
  }

  resetVoiceProviders(): void {
    this.settings.voiceProviders = resetVoiceProviderSettings(
      this.settings.voiceTtsVoice,
    );
    this.save();
    this.listeners.forEach((fn) => fn(this.settings));
  }

  onChange(fn: (settings: AppSettings) => void): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }
}

export const settingsManager = new SettingsManager();
