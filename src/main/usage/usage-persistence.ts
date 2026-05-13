/**
 * Thin read/write wrapper for notchy-usage.json in Electron's userData directory.
 * Keeps user settings (baseline, polling, quiet hours, snooze, fired thresholds)
 * across app restarts.
 */

import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import type { UsagePersistenceData } from "./types";

const FILENAME = "notchy-usage.json";

const DEFAULTS: UsagePersistenceData = {
  showUsage: true,
  showModelInfo: true,
  baselineMode: "auto",
  pollingEnabled: true,
  pollingIntervalActive: 30, // seconds
  pollingIntervalIdle: 120, // seconds
  quietHours: null,
  snoozeUntil: null,
  firedThresholds: {},
  highestObservedBlock: 0,
  highestObservedBlockCost: 0,
  lastUsageLimitMessage: null,
};

class UsagePersistence {
  private filePath: string;
  private data: UsagePersistenceData = { ...DEFAULTS };
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.filePath = path.join(app.getPath("userData"), FILENAME);
    this.load();
  }

  get(): UsagePersistenceData {
    return this.data;
  }

  /** Persist a partial update immediately (debounced 500ms). */
  update(changes: Partial<UsagePersistenceData>): void {
    Object.assign(this.data, changes);
    this.scheduleSave();
  }

  /** Persist changes made directly to the data object (already mutated by caller). */
  save(): void {
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.writeSync(), 500);
  }

  private writeSync(): void {
    try {
      fs.writeFileSync(
        this.filePath,
        JSON.stringify(this.data, null, 2),
        "utf-8",
      );
    } catch (err) {
      console.error("[UsagePersistence] Failed to save:", err);
    }
  }

  private load(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf-8");
        const parsed = JSON.parse(raw) as Partial<UsagePersistenceData>;
        // Merge with defaults so new fields are populated after upgrades
        this.data = { ...DEFAULTS, ...parsed };
        // Migration: old baselineMode was a token count (≥ 1000).
        // New semantic is USD cost — reset stale token values to "auto".
        if (
          typeof this.data.baselineMode === "number" &&
          this.data.baselineMode >= 1000
        ) {
          this.data.baselineMode = "auto";
        }
        // Migration: highestObservedBlockCost is no longer used in baseline
        // calculation (switched to p75 in block-engine). Reset any stale value
        // that could have been anchored to an outlier session.
        this.data.highestObservedBlockCost = 0;
      }
    } catch {
      // Corrupted file — start fresh
      this.data = { ...DEFAULTS };
    }
  }
}

export const usagePersistence = new UsagePersistence();
