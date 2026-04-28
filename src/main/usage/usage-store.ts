/**
 * UsageStore — the single stateful orchestrator for the ccusage subsystem.
 *
 * Responsibilities:
 *  - Cold-load all JSONL on startup, then poll incrementally
 *  - Compute blocks, burn rate, projection, breakdown on every refresh
 *  - Detect threshold crossings and fire OS notifications
 *  - Publish UsageState via IPC to the notch renderer and detail panel
 *  - Coordinate the "worry mode" mascot modifier at 90%
 */

import { Notification, BrowserWindow, ipcMain, shell } from "electron";
import type {
  UsageEntry,
  UsageState,
  UsageBlock,
  FileReadState,
} from "./types";
import { getClaudePaths, loadAll, loadIncremental } from "./jsonl-reader";
import {
  identifyBlocks,
  getActiveBlock,
  filterRecentBlocks,
  calculateBurnRate,
  projectBlockUsage,
  deriveAutoBaseline,
  etaToPercent,
} from "./block-engine";
import { buildBreakdown } from "./aggregator";
import {
  detectThresholdEvents,
  recordFiredThresholds,
  snooze,
  clearSnooze,
  type ThresholdEvent,
} from "./threshold-detector";
import { usagePersistence } from "./usage-persistence";
import { sessionStore } from "../session-store";
import { TerminalStatus } from "../../shared/types";
import { IPC } from "../../shared/ipc-channels";

// ─── Constants ────────────────────────────────────────────────────────────────

const SNOOZE_DURATION_MS = 60 * 60 * 1000; // 1 hour

// ─── Store ────────────────────────────────────────────────────────────────────

class UsageStore {
  private state: UsageState | null = null;
  private allEntries: UsageEntry[] = [];
  private fileStates = new Map<string, FileReadState>();
  private dedupSeen = new Set<string>();
  private claudePaths: string[] = [];
  private pollingTimer: NodeJS.Timeout | null = null;
  private notchWin: BrowserWindow | null = null;
  private panelWin: BrowserWindow | null = null;
  private limitResetTime: number | null = null;

  // ── Initialisation ──────────────────────────────────────────────────────────

  async init(notchWindow: BrowserWindow): Promise<void> {
    this.notchWin = notchWindow;

    this.claudePaths = await getClaudePaths();
    if (this.claudePaths.length === 0) {
      console.warn(
        "[UsageStore] No Claude data directories found — usage tracking disabled",
      );
      return;
    }

    // Cold load
    const { entries, fileStates, limitResetTime } = await loadAll(
      this.claudePaths,
    );
    this.allEntries = entries;
    this.fileStates = fileStates;
    this.limitResetTime = limitResetTime;

    // Build dedup set from loaded entries
    for (const e of entries) {
      if (e._dedupHash) this.dedupSeen.add(e._dedupHash);
    }

    this.recompute();
    this.startPolling();

    console.log(
      `[UsageStore] Initialised — ${entries.length} entries from ${this.claudePaths.join(", ")}`,
    );
  }

  /** Call when the detail panel window is created so we can push updates to it. */
  setPanelWindow(win: BrowserWindow | null): void {
    this.panelWin = win;
  }

  // ── State access ────────────────────────────────────────────────────────────

  getState(): UsageState | null {
    return this.state;
  }

  // ── Polling ─────────────────────────────────────────────────────────────────

  private startPolling(): void {
    this.stopPolling();
    const p = usagePersistence.get();
    if (!p.pollingEnabled) return;

    const intervalMs = this.activeIntervalMs();
    this.pollingTimer = setInterval(() => this.refresh(), intervalMs);
  }

  private stopPolling(): void {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
  }

  /** Restart polling with the current interval (call when session state changes). */
  restartPolling(): void {
    this.startPolling();
  }

  private activeIntervalMs(): number {
    const p = usagePersistence.get();
    const isActive = sessionStore
      .getSessions()
      .some(
        (s) =>
          s.status === TerminalStatus.Working ||
          s.status === TerminalStatus.WaitingForInput,
      );
    return (isActive ? p.pollingIntervalActive : p.pollingIntervalIdle) * 1000;
  }

  // ── Refresh ─────────────────────────────────────────────────────────────────

  async refresh(): Promise<void> {
    if (this.claudePaths.length === 0) return;

    try {
      const { newEntries, limitResetTime } = await loadIncremental(
        this.claudePaths,
        this.fileStates,
        this.dedupSeen,
      );

      if (newEntries.length > 0) {
        this.allEntries.push(...newEntries);
        if (limitResetTime) {
          this.limitResetTime = Math.max(
            this.limitResetTime ?? 0,
            limitResetTime,
          );
        }
      }

      // Recompute even with no new entries — block active/inactive status changes with time
      this.recompute();
    } catch (err) {
      console.error("[UsageStore] Refresh error:", err);
    }
  }

  // ── Core computation ────────────────────────────────────────────────────────

  private recompute(): void {
    const now = Date.now();
    const p = usagePersistence.get();

    // Identify blocks from all entries
    const allBlocks = identifyBlocks(
      this.allEntries,
      this.limitResetTime,
      undefined,
      now,
    );
    const recentBlocks = filterRecentBlocks(allBlocks);
    const activeBlock = getActiveBlock(recentBlocks);

    // Baseline
    const baseline =
      p.baselineMode === "auto"
        ? Math.max(deriveAutoBaseline(allBlocks), p.highestObservedBlock)
        : p.baselineMode;

    // Burn rate & projection (only for active block)
    const burnRate = activeBlock
      ? calculateBurnRate(activeBlock, this.allEntries)
      : null;
    const projection = activeBlock
      ? projectBlockUsage(activeBlock, burnRate, now)
      : null;

    // Current block %
    const currentTokens =
      projection?.projectedTotalTokens ?? activeBlock?.totalTokens ?? 0;
    const currentPercent = baseline > 0 ? (currentTokens / baseline) * 100 : 0;

    // Update highest observed for auto-baseline calibration
    if (activeBlock && activeBlock.totalTokens > p.highestObservedBlock) {
      usagePersistence.update({
        highestObservedBlock: activeBlock.totalTokens,
      });
    }

    // ETA to 90%
    const eta90 = activeBlock
      ? etaToPercent(activeBlock, burnRate, baseline, 90, now)
      : null;

    // Breakdown (last 14 days)
    const cutoff14d = now - 14 * 24 * 60 * 60 * 1000;
    const recentEntries = this.allEntries.filter(
      (e) => e.timestamp >= cutoff14d,
    );
    const breakdown = buildBreakdown(recentEntries);

    // Limit reset time
    const usageLimitResetTime =
      this.limitResetTime && this.limitResetTime > now
        ? this.limitResetTime
        : null;

    const worryMode = currentPercent >= 90;

    // Persist latest limit message
    if (
      this.limitResetTime &&
      (!p.lastUsageLimitMessage ||
        this.limitResetTime > p.lastUsageLimitMessage.resetTime)
    ) {
      usagePersistence.update({
        lastUsageLimitMessage: { resetTime: this.limitResetTime, seenAt: now },
      });
    }

    const newState: UsageState = {
      currentBlock: activeBlock,
      currentPercent: Math.round(currentPercent * 10) / 10,
      blockResetAt: activeBlock?.endTime ?? null,
      baseline,
      burnRate,
      projection,
      etaTo90: eta90,
      blocks: recentBlocks.slice().reverse(), // newest first
      breakdown,
      usageLimitResetTime,
      lastRefreshed: now,
      claudePathsFound: this.claudePaths,
      worryMode,
    };

    const prevState = this.state;
    this.state = newState;

    // Detect & fire threshold events
    this.handleThresholds(activeBlock, currentPercent, burnRate, baseline, p);

    // Emit to renderers
    this.broadcast(newState);

    // Trigger worry-mode mascot modifier if changed
    if (prevState?.worryMode !== worryMode) {
      this.notchWin?.webContents.send(IPC.USAGE_WORRY_MODE, worryMode);
    }
  }

  // ── Threshold handling ──────────────────────────────────────────────────────

  private handleThresholds(
    block: UsageBlock | null,
    currentPercent: number,
    burnRate: ReturnType<typeof calculateBurnRate>,
    baseline: number,
    p: ReturnType<typeof usagePersistence.get>,
  ): void {
    const events = detectThresholdEvents(
      block,
      currentPercent,
      burnRate,
      baseline,
      p,
    );
    if (events.length === 0) return;

    for (const event of events) {
      this.fireNotification(event);
    }

    recordFiredThresholds(
      p,
      block!.id,
      events.map((e) => e.level),
    );
    usagePersistence.save();
  }

  private fireNotification(event: ThresholdEvent): void {
    let title: string;
    let body: string;

    switch (event.level) {
      case "50":
        title = "Usage at 50%";
        body = "Half your 5-hour block is used. Keep an eye on it.";
        break;
      case "75":
        title = "Usage at 75% ⚠️";
        body =
          "Three-quarters of your block used. Consider wrapping up large tasks.";
        break;
      case "90":
        title = "Usage at 90% 🔴";
        body = "Almost at your block limit! Claude may slow down or stop soon.";
        break;
      case "predictive":
        title = `90% in ~${event.etaMinutes} min ⏱️`;
        body = `At current burn rate you'll hit your block limit in about ${event.etaMinutes} minutes.`;
        break;
    }

    try {
      const n = new Notification({ title: title!, body: body! });
      n.on("click", () => this.openPanel());
      n.show();
    } catch {
      // Notifications may not be available on all Windows configurations
    }

    // Also send to notch renderer as an in-app event
    this.notchWin?.webContents.send(IPC.USAGE_THRESHOLD_EVENT, event);
  }

  // ── Detail panel ────────────────────────────────────────────────────────────

  openPanel(): void {
    if (this.panelWin && !this.panelWin.isDestroyed()) {
      this.panelWin.focus();
      return;
    }

    const win = new BrowserWindow({
      width: 480,
      height: 580,
      minWidth: 360,
      minHeight: 400,
      title: "Notchy — Usage",
      backgroundColor: "#0f1117",
      webPreferences: {
        // From dist/main/main/usage/ → up 3 levels → dist/ → preload.js
        preload: require("path").join(
          __dirname,
          "..",
          "..",
          "..",
          "preload.js",
        ),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
      autoHideMenuBar: true,
    });

    const isDev = process.env.NODE_ENV === "development";
    if (isDev) {
      win.loadURL("http://localhost:5175"); // usage panel dev server port
    } else {
      // From dist/main/main/usage/ → up 3 levels → dist/ → usage-panel/index.html
      win.loadFile(
        require("path").join(
          __dirname,
          "..",
          "..",
          "..",
          "usage-panel",
          "index.html",
        ),
      );
    }

    win.on("closed", () => {
      this.panelWin = null;
    });

    this.panelWin = win;

    // Push current state as soon as the panel is ready
    win.webContents.once("did-finish-load", () => {
      if (this.state) {
        win.webContents.send(IPC.USAGE_STATE_UPDATED, this.state);
      }
    });
  }

  // ── IPC broadcast ───────────────────────────────────────────────────────────

  private broadcast(state: UsageState): void {
    this.notchWin?.webContents.send(IPC.USAGE_STATE_UPDATED, state);
    if (this.panelWin && !this.panelWin.isDestroyed()) {
      this.panelWin.webContents.send(IPC.USAGE_STATE_UPDATED, state);
    }
  }

  // ── Settings mutations ──────────────────────────────────────────────────────

  setPolling(
    enabled: boolean,
    intervalActive?: number,
    intervalIdle?: number,
  ): void {
    usagePersistence.update({
      pollingEnabled: enabled,
      ...(intervalActive !== undefined && {
        pollingIntervalActive: intervalActive,
      }),
      ...(intervalIdle !== undefined && { pollingIntervalIdle: intervalIdle }),
    });
    this.startPolling();
  }

  setBaseline(mode: "auto" | number): void {
    usagePersistence.update({ baselineMode: mode });
    this.recompute();
  }

  setQuietHours(enabled: boolean, from?: string, to?: string): void {
    usagePersistence.update({
      quietHours: enabled
        ? { enabled: true, from: from ?? "22:00", to: to ?? "09:00" }
        : null,
    });
  }

  snooze(): void {
    const p = usagePersistence.get();
    snooze(p, SNOOZE_DURATION_MS);
    usagePersistence.save();
  }

  clearSnooze(): void {
    const p = usagePersistence.get();
    clearSnooze(p);
    usagePersistence.save();
  }

  destroy(): void {
    this.stopPolling();
    this.panelWin = null;
    this.notchWin = null;
  }
}

export const usageStore = new UsageStore();
