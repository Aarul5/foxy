import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { AppSettings, DEFAULT_SETTINGS } from '../shared/types';

const SETTINGS_FILE = 'notchy-settings.json';

class SettingsManager {
  private settings: AppSettings;
  private filePath: string;
  private listeners: Array<(settings: AppSettings) => void> = [];

  constructor() {
    this.filePath = path.join(app.getPath('userData'), SETTINGS_FILE);
    this.settings = this.load();
  }

  private load(): AppSettings {
    try {
      if (fs.existsSync(this.filePath)) {
        const data = fs.readFileSync(this.filePath, 'utf-8');
        return { ...DEFAULT_SETTINGS, ...JSON.parse(data) };
      }
    } catch {
      // Fall through to defaults
    }
    return { ...DEFAULT_SETTINGS };
  }

  private save(): void {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.settings, null, 2));
    } catch (err) {
      console.error('Failed to save settings:', err);
    }
  }

  get<K extends keyof AppSettings>(key: K): AppSettings[K] {
    return this.settings[key];
  }

  set<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
    this.settings[key] = value;
    this.save();
    this.listeners.forEach((fn) => fn(this.settings));
  }

  getAll(): AppSettings {
    return { ...this.settings };
  }

  setAll(partial: Partial<AppSettings>): void {
    Object.assign(this.settings, partial);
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
