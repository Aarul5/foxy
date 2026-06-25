/**
 * UsageStore — the single stateful orchestrator for the ccusage subsystem.
 *
 * Responsibilities:
 *  - Cold-load all JSONL on startup, then poll incrementally
 *  - Compute blocks, burn rate, projection, breakdown on every refresh
 *  - Detect threshold crossings and fire OS notifications
 *  - Publish UsageState via IPC to the Foxy overlay and detail panel
 *  - Coordinate the "worry mode" mascot modifier at 90%
 */

import { Notification, BrowserWindow } from "electron";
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
  deriveAutoBaselineCost,
} from "./block-engine";
import { calculateCost } from "./pricing";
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
  private mascotWin: BrowserWindow | null = null;
  private panelWin: BrowserWindow | null = null;
  private limitResetTime: number | null = null;

  // ── Initialisation ──────────────────────────────────────────────────────────

  async init(mascotWindow: BrowserWindow): Promise<void> {
    this.mascotWin = mascotWindow;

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
    // Compute costUSD for every entry (JSONL doesn't store it; we derive from pricing)
    this.allEntries = entries.map((e) => ({
      ...e,
      costUSD: e.costUSD > 0 ? e.costUSD : calculateCost(e),
    }));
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

  /** Forward an arbitrary IPC message to the panel window (if open). */
  sendToPanel(channel: string, ...args: unknown[]): void {
    if (this.panelWin && !this.panelWin.isDestroyed()) {
      this.panelWin.webContents.send(channel, ...args);
    }
  }

  // ── State access ────────────────────────────────────────────────────────────

  getState(): UsageState | null {
    return this.state;
  }

  getSettings() {
    const p = usagePersistence.get();
    return {
      pollingEnabled: p.pollingEnabled,
      pollingIntervalActive: p.pollingIntervalActive,
      pollingIntervalIdle: p.pollingIntervalIdle,
      baselineMode: p.baselineMode,
      quietHours: p.quietHours,
      showModelInfo: p.showModelInfo ?? true,
    };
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
        // Compute costUSD for new entries before storing
        const costed = newEntries.map((e) => ({
          ...e,
          costUSD: e.costUSD > 0 ? e.costUSD : calculateCost(e),
        }));
        this.allEntries.push(...costed);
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

    // ── Cost-based baseline (more accurate than token-based) ──────────────────
    // Token counts are dominated by cache_creation tokens which inflate the
    // baseline enormously. Using USD cost naturally weights all token types
    // by their actual price, matching Anthropic's own cost-weighted limit.
    const autoBaselineCost = deriveAutoBaselineCost(allBlocks);
    const baselineCostUSD = (() => {
      if (p.baselineMode === "auto") {
        // p75 of prior block costs — see deriveAutoBaselineCost for rationale.
        // Do NOT mix in highestObservedBlockCost: that field can get stuck at an
        // outlier value from a single mega-session and permanently inflate the baseline.
        return autoBaselineCost;
      }
      // Manual mode: p.baselineMode is a USD amount (e.g. 5, 10, 20)
      return p.baselineMode as number;
    })();

    // Burn rate & projection (only for active block)
    const burnRate = activeBlock
      ? calculateBurnRate(activeBlock, this.allEntries)
      : null;
    const projection = activeBlock
      ? projectBlockUsage(activeBlock, burnRate, now)
      : null;

    // Current block cost (use projection if available, else actual)
    const currentCost =
      projection?.projectedTotalCost ?? activeBlock?.costUSD ?? 0;
    const currentPercent =
      baselineCostUSD > 0 ? (currentCost / baselineCostUSD) * 100 : 0;

    // Active model — per-session lookup via _sessionKey = hookSessionId = JSONL filename UUID.
    // For each Working/WaitingForInput session, find its most-recent JSONL entry by matching
    // _sessionKey to the hook session_id. This gives correct multi-session display
    // ("Claude Sonnet 4.6 · Claude Opus 4.7") without mixing sessions.
    //
    // Fallback: if Tier 1 finds no entries for a session (rare race where hook fires a
    // few milliseconds before the JSONL assistant entry is flushed to disk), search entries
    // written in the last 90 seconds only. Using a tight window prevents stale entries from
    // hours-old sessions in the same 5-hour block from poisoning the display.
    const FALLBACK_WINDOW_MS = 90 * 1000; // 90 s — covers any JSONL write delay
    const activeHookIds = sessionStore.getActiveHookSessionIds();
    let activeModel: string | null = null;
    if (activeHookIds.length > 0) {
      const perSessionModels = new Set<string>();
      for (const hookId of activeHookIds) {
        const entry = [...this.allEntries]
          .filter((e) => e._sessionKey === hookId && e.model)
          .sort((a, b) => b.timestamp - a.timestamp)[0];
        if (entry?.model) perSessionModels.add(entry.model);
      }

      if (perSessionModels.size > 0) {
        activeModel = [...perSessionModels].join(" · ");
      } else {
        // Fallback: tight 90-second window so we never show a model from a
        // session that ended hours ago in the same block
        const cutoff = now - FALLBACK_WINDOW_MS;
        const fallback = [...this.allEntries]
          .filter((e) => e.timestamp >= cutoff && e.model)
          .sort((a, b) => b.timestamp - a.timestamp)[0];
        activeModel = fallback?.model ?? null;
      }
    }

    // ETA to 90% — cost-based: how long until block.costUSD reaches 90% of budget
    const eta90 = (() => {
      if (!activeBlock || !burnRate || burnRate.costPerHour <= 0) return null;
      const targetCost = baselineCostUSD * 0.9;
      const currentCost = activeBlock.costUSD;
      if (currentCost >= targetCost) return null;
      const costPerMinute = burnRate.costPerHour / 60;
      if (costPerMinute <= 0) return null;
      const minutesNeeded = (targetCost - currentCost) / costPerMinute;
      const eta = now + minutesNeeded * 60_000;
      return eta < activeBlock.endTime ? eta : null;
    })();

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
    const showModelInfo = p.showModelInfo ?? true;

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
      baselineCostUSD,
      burnRate,
      projection,
      etaTo90: eta90,
      blocks: recentBlocks.slice().reverse(), // newest first
      breakdown,
      usageLimitResetTime,
      lastRefreshed: now,
      claudePathsFound: this.claudePaths,
      worryMode,
      activeModel,
      showUsage: p.showUsage,
      showModelInfo,
    };

    const prevState = this.state;
    this.state = newState;

    // Detect & fire threshold events
    this.handleThresholds(
      activeBlock,
      currentPercent,
      burnRate,
      baselineCostUSD,
      p,
    );

    // Emit to renderers
    this.broadcast(newState);

    // Trigger worry-mode mascot modifier if changed
    if (prevState?.worryMode !== worryMode) {
      if (this.mascotWin && !this.mascotWin.isDestroyed()) {
        this.mascotWin.webContents.send(IPC.USAGE_WORRY_MODE, worryMode);
      }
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

    // Also send to Foxy overlay as an in-app event
    if (this.mascotWin && !this.mascotWin.isDestroyed()) {
      this.mascotWin.webContents.send(IPC.USAGE_THRESHOLD_EVENT, event);
    }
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
      title: "Foxy",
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
    // Always push full state to Foxy — it reads state.showUsage to gate
    // the LED meter independently while keeping the model label visible.
    if (this.mascotWin && !this.mascotWin.isDestroyed()) {
      this.mascotWin.webContents.send(IPC.USAGE_STATE_UPDATED, state);
    }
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

  setShowModelInfo(enabled: boolean): void {
    usagePersistence.update({ showModelInfo: enabled });
    this.recompute();
  }

  setShowUsage(enabled: boolean): void {
    usagePersistence.update({ showUsage: enabled });
    // Recompute so the new showUsage value is broadcast in state immediately.
    // Foxy gates the LED on state.showUsage; the model label is
    // shown independently, so there is no need to clear the overlay on disable.
    this.recompute();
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
    this.mascotWin = null;
  }
}

export const usageStore = new UsageStore();
