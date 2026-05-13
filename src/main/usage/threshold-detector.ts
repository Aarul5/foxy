/**
 * Detects when usage crosses alert thresholds and manages snooze/quiet-hours.
 * Emits typed events that usage-store forwards to the OS notification system.
 */

import type { UsageBlock, BurnRate, UsagePersistenceData } from "./types";
import { etaToPercent } from "./block-engine";

// ─── Types ────────────────────────────────────────────────────────────────────

export type ThresholdLevel = "50" | "75" | "90" | "predictive";

export interface ThresholdEvent {
  level: ThresholdLevel;
  blockId: string;
  currentPercent: number;
  etaMinutes?: number; // only for "predictive"
}

// ─── Quiet-hours check ────────────────────────────────────────────────────────

/** Returns true when the current local time falls inside the quiet-hours window. */
function isQuietHours(
  quietHours: UsagePersistenceData["quietHours"],
  now = Date.now(),
): boolean {
  if (!quietHours?.enabled) return false;

  const d = new Date(now);
  const currentMinutes = d.getHours() * 60 + d.getMinutes();

  const [fromH, fromM] = quietHours.from.split(":").map(Number);
  const [toH, toM] = quietHours.to.split(":").map(Number);
  const fromMinutes = fromH * 60 + fromM;
  const toMinutes = toH * 60 + toM;

  if (fromMinutes <= toMinutes) {
    // Same-day window e.g. 09:00–18:00
    return currentMinutes >= fromMinutes && currentMinutes < toMinutes;
  } else {
    // Overnight window e.g. 22:00–08:00
    return currentMinutes >= fromMinutes || currentMinutes < toMinutes;
  }
}

/** Returns true when notifications are currently snoozed. */
function isSnoozed(snoozeUntil: number | null, now = Date.now()): boolean {
  return snoozeUntil !== null && now < snoozeUntil;
}

// ─── Threshold checking ───────────────────────────────────────────────────────

const FIXED_THRESHOLDS: Array<{ level: ThresholdLevel; percent: number }> = [
  { level: "50", percent: 50 },
  { level: "75", percent: 75 },
  { level: "90", percent: 90 },
];

/** Minutes before predicted 90%-hit to fire the predictive alert. */
const PREDICTIVE_WARNING_MINUTES = 15;

/**
 * Compute which threshold events should fire this poll cycle.
 *
 * - Checks fixed thresholds (50 / 75 / 90 %)
 * - Checks predictive ETA (fires when <15 min to 90%)
 * - Suppresses already-fired events for this block
 * - Suppresses during snooze or quiet hours
 */
export function detectThresholdEvents(
  block: UsageBlock | null,
  currentPercent: number,
  burnRate: BurnRate | null,
  baseline: number,
  persistence: UsagePersistenceData,
  now = Date.now(),
): ThresholdEvent[] {
  if (!block || block.isGap || !block.isActive) return [];

  const suppressed =
    isSnoozed(persistence.snoozeUntil, now) ||
    isQuietHours(persistence.quietHours, now);

  const alreadyFired = new Set<ThresholdLevel>(
    persistence.firedThresholds[block.id] ?? [],
  );

  const events: ThresholdEvent[] = [];

  // ── Fixed thresholds ──────────────────────────────────────────────────────
  for (const { level, percent } of FIXED_THRESHOLDS) {
    if (currentPercent >= percent && !alreadyFired.has(level)) {
      if (!suppressed) {
        events.push({ level, blockId: block.id, currentPercent });
      } else {
        // Still record as fired so we don't double-fire once snooze ends
        alreadyFired.add(level);
      }
    }
  }

  // ── Predictive (ETA to 90%) ───────────────────────────────────────────────
  if (!alreadyFired.has("predictive") && !alreadyFired.has("90")) {
    const eta90 = etaToPercent(block, burnRate, baseline, 90, now);
    if (eta90 !== null) {
      const minutesRemaining = (eta90 - now) / 60_000;
      if (minutesRemaining <= PREDICTIVE_WARNING_MINUTES) {
        if (!suppressed) {
          events.push({
            level: "predictive",
            blockId: block.id,
            currentPercent,
            etaMinutes: Math.round(minutesRemaining),
          });
        } else {
          alreadyFired.add("predictive");
        }
      }
    }
  }

  return events;
}

/**
 * Record that a set of threshold levels have been fired for a block.
 * Mutates the firedThresholds map in persistence data (caller must save).
 */
export function recordFiredThresholds(
  persistence: UsagePersistenceData,
  blockId: string,
  levels: ThresholdLevel[],
): void {
  if (!persistence.firedThresholds[blockId]) {
    persistence.firedThresholds[blockId] = [];
  }
  for (const level of levels) {
    if (!persistence.firedThresholds[blockId].includes(level)) {
      persistence.firedThresholds[blockId].push(level);
    }
  }

  // Prune old block IDs to avoid unbounded growth (keep last 20 blocks)
  const keys = Object.keys(persistence.firedThresholds);
  if (keys.length > 20) {
    const oldest = keys.slice(0, keys.length - 20);
    for (const k of oldest) delete persistence.firedThresholds[k];
  }
}

/** Snooze alerts for the given number of milliseconds. */
export function snooze(
  persistence: UsagePersistenceData,
  durationMs: number,
  now = Date.now(),
): void {
  persistence.snoozeUntil = now + durationMs;
}

/** Clear snooze. */
export function clearSnooze(persistence: UsagePersistenceData): void {
  persistence.snoozeUntil = null;
}
