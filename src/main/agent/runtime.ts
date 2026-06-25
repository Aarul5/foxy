// Foxy Agent — runtime (owns the agent loop / scheduler).
//
// Registers scheduler jobs from settings and reacts to settings changes. The
// scheduling LOGIC (configureCalendarSync) is pure and unit-testable with an
// injected Scheduler; init()/applyFromSettings()/runCalendarSync() are the thin
// Electron-coupled glue (settings + connector service), lazily required so this
// module stays import-safe and never destabilises startup.

import { Scheduler } from "./scheduler";

const CALENDAR_SYNC_JOB = "calendar-sync";
const MEETING_PREP_JOB = "meeting-prep";
/** How often to scan for meetings entering the prep window. */
const PREP_SCAN_MIN = 3;
/** Lead time before a meeting to prep it. */
const PREP_LEAD_MS = 10 * 60_000;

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

  /** Register / remove the periodic meeting-prep scan. Pure (injected scanFn). */
  configureMeetingPrep(
    enabled: boolean,
    scanFn: () => void | Promise<void>,
  ): void {
    if (this.scheduler.has(MEETING_PREP_JOB)) {
      this.scheduler.unregister(MEETING_PREP_JOB);
    }
    if (!enabled) return;
    this.scheduler.register({
      id: MEETING_PREP_JOB,
      kind: "interval",
      everyMs: PREP_SCAN_MIN * 60_000,
      runImmediately: true,
      handler: () => scanFn(),
    });
  }

  hasMeetingPrepJob(): boolean {
    return this.scheduler.has(MEETING_PREP_JOB);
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
    // Meeting prep rides the same enable flag (no calendar sync → nothing to prep).
    this.configureMeetingPrep(enabled, () => this.runMeetingPrep());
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

  /**
   * Scan for meetings entering the prep window, generate a brief via the LLM
   * layer, surface it through the InteractionBroker, and mark it prepped
   * (idempotent). Only calls the LLM when there's actually a meeting due, so a
   * 3-min scan with no upcoming meetings costs nothing.
   */
  private async runMeetingPrep(): Promise<void> {
    const { agentConnectorService } = require("./connector-service");
    const {
      selectDueForPrep,
      MeetingPrepService,
      buildPrepMarkdown,
      buildPrepFilename,
      buildPrepSummary,
      PREP_READ_TOOLS,
      PREP_MODEL,
      PREP_MAX_TURNS,
    } = require("./meeting-prep");
    const { LlmService, ClaudeCliInvoker } = require("./llm");
    const { interactionBroker } = require("../interaction");
    const { audit } = require("../audit-logger");

    const meetings = agentConnectorService.getUpcomingMeetings(PREP_LEAD_MS);
    const prepped = agentConnectorService.getPreppedMeetingIds();
    const due = selectDueForPrep(meetings, Date.now(), PREP_LEAD_MS, prepped);
    if (!due.length) return;

    // Agentic invoker: read-only Slack/Notion/ADO tools, no permission prompts
    // (bypass is safe — the toolset has no write tools), capped turns, on a
    // balanced model to protect the usage block.
    const invoker = new ClaudeCliInvoker({
      model: PREP_MODEL,
      tools: PREP_READ_TOOLS,
      permissionMode: "bypassPermissions",
      maxTurns: PREP_MAX_TURNS,
      timeoutMs: 240_000,
    });
    const svc = new MeetingPrepService(new LlmService(invoker));

    for (const m of due) {
      try {
        const now = Date.now();
        const attendees = agentConnectorService.getAttendees(m.id);
        const brief = await svc.generate(m, attendees, now);

        // Persist the full brief as a Markdown artifact; DB keeps only the ref.
        const markdown = buildPrepMarkdown(m, attendees, brief, now);
        const filename = buildPrepFilename(m, now);
        const saved = agentConnectorService.saveMeetingPrep(
          m,
          brief.confidence,
          filename,
          markdown,
        );

        // Alert: title + when + summary + a link to the full artifact.
        interactionBroker.present({
          title: `Prep: ${m.title ?? "meeting"}`,
          body: buildPrepSummary(m, brief),
          speakable: brief.speakable,
          source: "meeting-prep",
          link: saved?.filePath,
        });
        audit.log("AGENT", "INFO", "meeting prepped", {
          meetingId: m.id,
          title: m.title,
          confidence: brief.confidence,
          sources: brief.sources.length,
          file: saved?.filePath,
        });
      } catch (err) {
        audit.log("AGENT", "WARN", "meeting prep failed", {
          meetingId: m.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

export const agentRuntime = new AgentRuntime();
