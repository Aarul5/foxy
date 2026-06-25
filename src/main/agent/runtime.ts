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
/** How long the before-prep Yes/No prompt waits before defaulting to skip. */
const PREP_CONFIRM_TIMEOUT_MS = 5 * 60_000;
/** How long an after-prep "ready"/"failed" alert waits to be acknowledged. */
const PREP_ACK_TIMEOUT_MS = 5 * 60_000;

export interface CalendarSyncConfig {
  enabled: boolean;
  intervalMin: number;
}

export class AgentRuntime {
  private readonly scheduler: Scheduler;
  private started = false;
  /** Guards against overlapping prep scans while a before-prep prompt is open. */
  private prepRunning = false;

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
   * Scan for meetings entering the prep window and run the before→after alert
   * flow for each, on the same surface as permission prompts (Foxy bubble +
   * mascot alert):
   *   1. Before — ask the user "prepare a briefing now?" (Yes/No). No (or an
   *      ignored prompt that lapses) records a skip marker so we never re-ask.
   *   2. After — on Yes, generate a grounded brief, persist the .md artifact,
   *      then surface a "ready" alert with the summary + a link to the file.
   *
   * Prompts are processed sequentially (one bubble at a time) and the whole
   * scan is guarded against re-entry, so an open prompt isn't double-asked by
   * the next 3-min scan. The LLM is only invoked after a Yes — declining costs
   * nothing.
   */
  private async runMeetingPrep(): Promise<void> {
    if (this.prepRunning) return;
    this.prepRunning = true;
    try {
      const { agentConnectorService } = require("./connector-service");
      const {
        selectDueForPrep,
        MeetingPrepService,
        buildPrepMarkdown,
        buildPrepFilename,
        buildPrepSummary,
        buildPrepConfirm,
        PREP_READ_TOOLS,
        PREP_MODEL,
        PREP_MAX_TURNS,
      } = require("./meeting-prep");
      const { LlmService, ClaudeCliInvoker } = require("./llm");
      const { interactionBroker } = require("../interaction");
      const { audit } = require("../audit-logger");

      const meetings = agentConnectorService.getUpcomingMeetings(PREP_LEAD_MS);
      const handled = agentConnectorService.getHandledMeetingIds();
      const due = selectDueForPrep(meetings, Date.now(), PREP_LEAD_MS, handled);
      if (!due.length) return;

      // The agentic prep service is built lazily — only once the user actually
      // says Yes — so a scan the user declines never constructs the invoker.
      // Read-only Slack/Notion/ADO tools; bypass is safe (no write tools);
      // capped turns on a balanced model to protect the usage block.
      let svc: any = null;
      const getSvc = () => {
        if (!svc) {
          const invoker = new ClaudeCliInvoker({
            model: PREP_MODEL,
            tools: PREP_READ_TOOLS,
            permissionMode: "bypassPermissions",
            maxTurns: PREP_MAX_TURNS,
            timeoutMs: 240_000,
          });
          svc = new MeetingPrepService(new LlmService(invoker));
        }
        return svc;
      };

      const closeOpt = [{ id: "close", label: "Close" }];
      for (const m of due) {
        // The `due` snapshot ages while earlier prompts are open (each can hold
        // up to PREP_CONFIRM_TIMEOUT_MS). Skip any meeting that has since
        // started — no point asking/prepping after it began. It won't be
        // re-selected next scan (startAt is now in the past).
        if (m.startAt == null || m.startAt <= Date.now()) continue;
        try {
          // ── Before: ask (Yes/No) on the Foxy bubble; fail-closed to skip. ──
          const ask = buildPrepConfirm(m);
          const yes = await interactionBroker.confirm({
            title: "Meeting prep",
            body: ask.body,
            speakable: ask.speakable,
            source: "meeting-prep",
            timeoutMs: PREP_CONFIRM_TIMEOUT_MS,
            defaultValue: false,
          });
          if (!yes) {
            agentConnectorService.markMeetingSkipped(m);
            audit.log("AGENT", "INFO", "meeting prep skipped", {
              meetingId: m.id,
              title: m.title,
            });
            continue;
          }
          // Up to PREP_CONFIRM_TIMEOUT_MS may have elapsed during the prompt —
          // bail before spending capped LLM turns on a meeting that has started.
          if (m.startAt <= Date.now()) continue;

          // ── Generate (grounded), persist artifact, keep only the ref in DB. ──
          const now = Date.now();
          const attendees = agentConnectorService.getAttendees(m.id);
          const brief = await getSvc().generate(m, attendees, now);
          const markdown = buildPrepMarkdown(m, attendees, brief, now);
          const filename = buildPrepFilename(m, now);
          const saved = agentConnectorService.saveMeetingPrep(
            m,
            brief.confidence,
            filename,
            markdown,
          );
          audit.log("AGENT", "INFO", "meeting prepped", {
            meetingId: m.id,
            title: m.title,
            confidence: brief.confidence,
            sources: brief.sources.length,
            file: saved?.filePath,
          });

          // ── After: "ready" alert — title + when + summary + file link +
          // Close. Awaited (not fire-and-forget) so it persists on the bubble
          // until acknowledged and isn't buried by the next meeting's prompt. ──
          await interactionBroker.ask({
            title: `Prep ready: ${m.title ?? "meeting"}`,
            body: buildPrepSummary(m, brief),
            speakable: brief.speakable,
            source: "meeting-prep",
            link: saved?.filePath,
            options: closeOpt,
            timeoutMs: PREP_ACK_TIMEOUT_MS,
            defaultOptionId: "close",
          });
        } catch (err) {
          audit.log("AGENT", "WARN", "meeting prep failed", {
            meetingId: m.id,
            error: err instanceof Error ? err.message : String(err),
          });
          // Mark handled so a persistent failure doesn't re-prompt every scan,
          // and tell the user (no error internals in the alert). Both guarded
          // so a secondary failure can't abort the remaining meetings.
          try {
            agentConnectorService.markMeetingFailed(m);
          } catch {
            /* best-effort */
          }
          try {
            await interactionBroker.ask({
              title: "Meeting prep failed",
              body: `Couldn't prepare a briefing for ${m.title ?? "the meeting"}. It's been skipped — you can prepare it manually.`,
              speakable: `Sorry, I couldn't prepare ${m.title ?? "the meeting"}.`,
              source: "meeting-prep",
              options: closeOpt,
              timeoutMs: PREP_ACK_TIMEOUT_MS,
              defaultOptionId: "close",
            });
          } catch {
            /* alerting is best-effort */
          }
        }
      }
    } finally {
      this.prepRunning = false;
    }
  }
}

export const agentRuntime = new AgentRuntime();
