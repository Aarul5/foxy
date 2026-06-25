// Foxy Agent — runtime (owns the agent loop / scheduler).
//
// Registers scheduler jobs from settings and reacts to settings changes. The
// scheduling LOGIC (configureCalendarSync) is pure and unit-testable with an
// injected Scheduler; init()/applyFromSettings()/runCalendarSync() are the thin
// Electron-coupled glue (settings + connector service), lazily required so this
// module stays import-safe and never destabilises startup.

import { Scheduler } from "./scheduler";

const CALENDAR_SYNC_JOB = "calendar-sync";

export interface CalendarSyncConfig {
  enabled: boolean;
  intervalMin: number;
}

export class AgentRuntime {
  private readonly scheduler: Scheduler;
  private started = false;

  constructor(scheduler?: Scheduler) {
    this.scheduler = scheduler ?? new Scheduler();
  }

  /**
   * Register / replace / remove the calendar-sync interval job to match the
   * given config. Pure relative to Electron — the sync work is the injected
   * syncFn. Idempotent: re-applying replaces the existing job.
   */
  configureCalendarSync(
    config: CalendarSyncConfig,
    syncFn: () => void | Promise<void>,
  ): void {
    if (this.scheduler.has(CALENDAR_SYNC_JOB)) {
      this.scheduler.unregister(CALENDAR_SYNC_JOB);
    }
    if (!config.enabled) return;
    const everyMs = Math.max(1, config.intervalMin) * 60_000;
    this.scheduler.register({
      id: CALENDAR_SYNC_JOB,
      kind: "interval",
      everyMs,
      runImmediately: true,
      handler: () => syncFn(),
    });
  }

  hasCalendarSyncJob(): boolean {
    return this.scheduler.has(CALENDAR_SYNC_JOB);
  }

  /** Start the scheduler and wire jobs from settings. Safe to call once; never throws. */
  init(): void {
    if (this.started) return;
    this.started = true;
    try {
      this.scheduler.start();
      this.applyFromSettings();
      const { settingsManager } = require("../settings-manager");
      settingsManager.onChange(() => this.applyFromSettings());
      const { audit } = require("../audit-logger");
      audit.log("AGENT", "INFO", "agent runtime started");
    } catch (err) {
      try {
        const { audit } = require("../audit-logger");
        audit.log("AGENT", "ERROR", "agent runtime init failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      } catch {
        /* logging unavailable — swallow so startup is never blocked */
      }
    }
  }

  private applyFromSettings(): void {
    const { settingsManager } = require("../settings-manager");
    const enabled = settingsManager.get("agentCalendarSyncEnabled") ?? false;
    const intervalMin =
      settingsManager.get("agentCalendarSyncIntervalMin") ?? 30;
    this.configureCalendarSync({ enabled, intervalMin }, () =>
      this.runCalendarSync(),
    );
  }

  private async runCalendarSync(): Promise<void> {
    const { agentConnectorService } = require("./connector-service");
    const graph = agentConnectorService
      .listConnectors()
      .find((c: { id: string }) => c.id === "msgraph-calendar");
    const account = graph?.accounts?.[0]?.account;
    if (!account) return; // not connected — nothing to sync yet
    await agentConnectorService.syncCalendar(account);
  }
}

export const agentRuntime = new AgentRuntime();
