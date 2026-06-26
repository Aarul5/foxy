// Foxy Agent — connector service (main-process bridge for the Connectors tab).
//
// This is the ONLY agent module the existing app imports. It is deliberately
// LAZY and DEFENSIVE: the agent datastore (better-sqlite3, a native module)
// and token store are not loaded until a connector action is actually invoked
// from the UI, and any failure (e.g. native ABI mismatch before electron-rebuild)
// is caught and surfaced as a connector status — never a startup crash. Foxy's
// existing features are unaffected whether or not the agent ever initializes.

import { app, shell } from "electron";
import * as path from "path";
import type Database from "better-sqlite3"; // type-only — erased at compile, no runtime require
import { settingsManager } from "../settings-manager";
import { audit } from "../audit-logger";

const SECRETS_DIRNAME = "foxy-secrets";
const SYNC_WINDOW_DAYS = 14;

export interface ConnectorAccount {
  account: string;
  status: string;
  expiresAt: number | null;
  scopes: string[] | null;
}

export interface ConnectorStatus {
  id: string;
  name: string;
  kind: "oauth" | "mcp";
  /** Whether the agent can act on this connector right now. */
  connected: boolean;
  accounts: ConnectorAccount[];
  /** Human-readable status line for the UI. */
  detail: string;
  /** True if required configuration (e.g. client id) is missing. */
  needsConfig?: boolean;
  /** Present config (non-secret) for prefilling the UI. */
  config?: { clientId: string; tenant: string };
  /** Calendar auto-sync state (msgraph only). */
  autoSync?: { enabled: boolean; intervalMin: number };
  /** Non-fatal error to surface (e.g. datastore unavailable). */
  error?: string;
}

export interface ActionResult {
  ok: boolean;
  account?: string;
  error?: string;
}

// Connectors reached through the user's existing Claude MCP — shown for
// awareness; they are configured in Claude, not here.
const MCP_CONNECTORS: { id: string; name: string }[] = [
  { id: "slack", name: "Slack" },
  { id: "jira", name: "Jira" },
  { id: "ado", name: "Azure DevOps" },
  { id: "notion", name: "Notion" },
];

export interface SyncResult {
  ok: boolean;
  created?: number;
  updated?: number;
  total?: number;
  upcoming?: { title: string | null; startAt: number | null }[];
  error?: string;
}

class AgentConnectorService {
  private initTried = false;
  private initError: string | null = null;
  // Concrete classes are lazy-required to keep the native module off the
  // startup path; the type is import-type-only (erased), so no runtime require.
  private db: Database.Database | null = null;
  private tokenStore: {
    listAccounts: () => Array<{
      connector: string;
      account: string;
      scopes: string[] | null;
      expiresAt: number | null;
      status: string;
    }>;
    deleteToken: (c: string, a: string) => void;
  } | null = null;

  /** Lazily open the datastore + token store. Returns false (sets initError) on failure. */
  private ensureInit(): boolean {
    if (this.initTried) return this.initError === null;
    this.initTried = true;
    try {
      // Lazy require: better-sqlite3 (native) is only touched here, on demand.
      const { openAgentDb, AGENT_DB_FILENAME } = require("./db");
      const { TokenStore, SafeStorageEncryptor } = require("./secrets");
      const dbPath = path.join(app.getPath("userData"), AGENT_DB_FILENAME);
      const opened = openAgentDb(dbPath);
      this.db = opened.db;
      const secretsDir = path.join(app.getPath("userData"), SECRETS_DIRNAME);
      this.tokenStore = new TokenStore(
        opened.db,
        new SafeStorageEncryptor(),
        secretsDir,
      );
      audit.log("AGENT", "INFO", "connector datastore initialized", {
        migration: opened.migration,
      });
      return true;
    } catch (err) {
      this.initError = err instanceof Error ? err.message : String(err);
      audit.log("AGENT", "ERROR", "connector datastore init failed", {
        error: this.initError,
      });
      return false;
    }
  }

  listConnectors(): ConnectorStatus[] {
    const clientId = settingsManager.get("msGraphClientId") ?? "";
    const tenant = settingsManager.get("msGraphTenant") ?? "organizations";

    // ─ MS Graph calendar (OAuth, live) ─
    const graph: ConnectorStatus = {
      id: "msgraph-calendar",
      name: "Outlook Calendar",
      kind: "oauth",
      connected: false,
      accounts: [],
      detail: "",
      config: { clientId, tenant },
      autoSync: {
        enabled: settingsManager.get("agentCalendarSyncEnabled") ?? false,
        intervalMin: settingsManager.get("agentCalendarSyncIntervalMin") ?? 30,
      },
      needsConfig: !clientId,
    };

    const ready = this.ensureInit();
    if (!ready) {
      graph.error = this.initError ?? "datastore unavailable";
      graph.detail = "Connector datastore unavailable";
    } else if (!clientId) {
      graph.detail = "Enter your Entra Client ID to connect";
    } else {
      const accounts = this.listMsGraphAccounts();
      graph.accounts = accounts;
      graph.connected = accounts.some((a) => a.status === "active");
      graph.detail = graph.connected
        ? `Connected: ${accounts.map((a) => a.account).join(", ")}`
        : "Not connected";
    }

    // ─ MCP connectors (informational) ─
    const mcp: ConnectorStatus[] = MCP_CONNECTORS.map((c) => ({
      id: c.id,
      name: c.name,
      kind: "mcp" as const,
      connected: true,
      accounts: [],
      detail: "Managed via Claude MCP",
    }));

    return [graph, ...mcp];
  }

  private listMsGraphAccounts(): ConnectorAccount[] {
    if (!this.tokenStore) return [];
    return this.tokenStore
      .listAccounts()
      .filter((a) => a.connector === "msgraph")
      .map((a) => ({
        account: a.account,
        status: a.status,
        expiresAt: a.expiresAt,
        scopes: a.scopes,
      }));
  }

  setMsGraphConfig(clientId: string, tenant: string): ActionResult {
    settingsManager.set("msGraphClientId", clientId.trim());
    settingsManager.set("msGraphTenant", (tenant || "organizations").trim());
    return { ok: true };
  }

  /**
   * Persist calendar auto-sync settings. The AgentRuntime listens for the
   * settings change and (re)schedules the job — so this just writes settings.
   */
  setAutoSync(enabled: boolean, intervalMin: number): ActionResult {
    const clamped = Math.min(1440, Math.max(1, Math.round(intervalMin || 30)));
    settingsManager.set("agentCalendarSyncEnabled", !!enabled);
    settingsManager.set("agentCalendarSyncIntervalMin", clamped);
    return { ok: true };
  }

  async signIn(connectorId: string): Promise<ActionResult> {
    if (connectorId !== "msgraph-calendar") {
      return {
        ok: false,
        error: `Connector "${connectorId}" has no sign-in here`,
      };
    }
    if (!this.ensureInit()) {
      return { ok: false, error: this.initError ?? "datastore unavailable" };
    }
    const clientId = settingsManager.get("msGraphClientId");
    const tenant = settingsManager.get("msGraphTenant") ?? "organizations";
    if (!clientId) {
      return { ok: false, error: "Set the Entra Client ID first" };
    }
    try {
      const { MsGraphAuth, signIn } = require("./auth");
      const auth = new MsGraphAuth({
        clientId,
        tenant,
        fetchFn: this.electronFetch(),
      });
      const coordinator = this.buildRedirectCoordinator();
      // Log the exact redirect URI sent — it must be registered in Entra under
      // "Mobile and desktop applications" (NOT "Web"); the port is ignored for
      // loopback so register it without one, e.g. http://localhost/oauth/callback.
      audit.log("AGENT", "INFO", "msgraph sign-in starting", {
        tenant,
        redirectUri: coordinator.redirectUri,
      });
      const { account } = await signIn(auth, this.tokenStore, {
        coordinator,
        openUrl: (url: string) => {
          void shell.openExternal(url);
        },
      });
      audit.log("AGENT", "INFO", "msgraph sign-in succeeded", { account });
      return { ok: true, account };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      audit.log("AGENT", "WARN", "msgraph sign-in failed", { error });
      return { ok: false, error };
    }
  }

  /**
   * Redirect coordinator backed by Foxy's EXISTING local HTTP server — no
   * separate port. The redirect URI is http://localhost:<hookPort>/oauth/callback
   * (register http://localhost/oauth/callback in Entra; the port is ignored for
   * loopback matching). Waits for the server's "oauthCallback" event whose
   * state matches ours.
   */
  private buildRedirectCoordinator() {
    const { hookHttpServer } = require("../http-server");
    const port: number = hookHttpServer.getPort();
    const redirectUri = `http://localhost:${port}/oauth/callback`;
    return {
      redirectUri,
      waitForCode: (state: string, timeoutMs = 300_000) =>
        new Promise<{ code: string; state: string }>((resolve, reject) => {
          const onCallback = (data: {
            code: string | null;
            state: string | null;
            error: string | null;
            errorDescription: string | null;
          }) => {
            if (data.state !== state) return; // not our sign-in
            cleanup();
            if (data.error) {
              reject(
                new Error(
                  `OAuth error: ${data.error}${data.errorDescription ? ` — ${data.errorDescription}` : ""}`,
                ),
              );
            } else if (data.code) {
              resolve({ code: data.code, state: data.state });
            } else {
              reject(new Error("OAuth callback missing code"));
            }
          };
          const timer = setTimeout(() => {
            cleanup();
            reject(new Error("sign-in timed out"));
          }, timeoutMs);
          const cleanup = () => {
            clearTimeout(timer);
            hookHttpServer.off("oauthCallback", onCallback);
          };
          hookHttpServer.on("oauthCallback", onCallback);
        }),
    };
  }

  disconnect(connectorId: string, account: string): ActionResult {
    if (connectorId !== "msgraph-calendar") {
      return { ok: false, error: "Not a disconnectable connector" };
    }
    if (!this.ensureInit() || !this.tokenStore) {
      return { ok: false, error: this.initError ?? "datastore unavailable" };
    }
    try {
      this.tokenStore.deleteToken("msgraph", account);
      audit.log("AGENT", "INFO", "msgraph disconnected", { account });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ── Meeting-prep data access (used by AgentRuntime's prep scan) ──

  /** Meetings starting within `withinMs` from now (for prep windowing). */
  getUpcomingMeetings(withinMs: number): Array<{
    id: number;
    title: string | null;
    startAt: number | null;
    endAt: number | null;
    agenda: string | null;
    status: string;
  }> {
    if (!this.ensureInit() || !this.db) return [];
    const now = Date.now();
    return this.db
      .prepare(
        `SELECT id, title, start_at AS startAt, end_at AS endAt, agenda, status
         FROM meetings WHERE start_at IS NOT NULL AND start_at > ? AND start_at <= ?
         ORDER BY start_at`,
      )
      .all(now, now + withinMs) as Array<{
      id: number;
      title: string | null;
      startAt: number | null;
      endAt: number | null;
      agenda: string | null;
      status: string;
    }>;
  }

  /** Meetings whose start is within today (local midnight → next midnight). */
  getMeetingsToday(): Array<{
    id: number;
    title: string | null;
    startAt: number | null;
  }> {
    if (!this.ensureInit() || !this.db) return [];
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = start.getTime() + 86_400_000;
    return this.db
      .prepare(
        `SELECT id, title, start_at AS startAt FROM meetings
         WHERE start_at >= ? AND start_at < ? ORDER BY start_at`,
      )
      .all(start.getTime(), end) as Array<{
      id: number;
      title: string | null;
      startAt: number | null;
    }>;
  }

  /** The most recent successfully-prepped meeting (status='prepped'), or null. */
  getLatestPrep(): {
    meetingId: number;
    title: string | null;
    meetingAt: number | null;
    filePath: string;
  } | null {
    if (!this.ensureInit() || !this.db) return null;
    const row = this.db
      .prepare(
        `SELECT meeting_id AS meetingId, title, meeting_at AS meetingAt, file_path AS filePath
         FROM meeting_preps WHERE status='prepped' ORDER BY created_at DESC LIMIT 1`,
      )
      .get() as
      | {
          meetingId: number;
          title: string | null;
          meetingAt: number | null;
          filePath: string;
        }
      | undefined;
    return row ?? null;
  }

  /** Attendees (joined to contacts) for a meeting. */
  getAttendees(meetingId: number): Array<{
    name: string | null;
    email: string;
    role: string | null;
    responseStatus: string | null;
  }> {
    if (!this.ensureInit() || !this.db) return [];
    return this.db
      .prepare(
        `SELECT c.display_name AS name, c.email AS email, ma.role AS role,
                ma.response_status AS responseStatus
         FROM meeting_attendees ma JOIN contacts c ON c.id = ma.contact_id
         WHERE ma.meeting_id = ?`,
      )
      .all(meetingId) as Array<{
      name: string | null;
      email: string;
      role: string | null;
      responseStatus: string | null;
    }>;
  }

  /**
   * Meeting ids already HANDLED — prepped, skipped, or failed. The prep scan
   * treats all three as done so it never re-prompts about the same meeting.
   *
   * KNOWN LIMITATION: keyed on meeting_id only. If a handled meeting is later
   * rescheduled to a new time (same id, moved start_at), it stays "handled" and
   * is not re-prepped. Reschedule-aware re-prep (compare stored meeting_at vs
   * current start_at) is a deliberate follow-up, tracked in AGENT-PLAN.md.
   */
  getHandledMeetingIds(): Set<number> {
    if (!this.ensureInit() || !this.db) return new Set();
    const rows = this.db
      .prepare("SELECT meeting_id FROM meeting_preps")
      .all() as { meeting_id: number }[];
    return new Set(rows.map((r) => r.meeting_id));
  }

  /**
   * Record a terminal, artifact-less outcome for a meeting so the scan stops
   * offering it: 'skipped' (user declined / let the prompt lapse) or 'failed'
   * (accepted, but generation errored). Both enter getHandledMeetingIds().
   * Never clobbers an existing prep (ON CONFLICT DO NOTHING).
   */
  private recordHandled(
    meeting: { id: number; title: string | null; startAt: number | null },
    status: "skipped" | "failed",
  ): void {
    if (!this.ensureInit() || !this.db) return;
    this.db
      .prepare(
        `INSERT INTO meeting_preps (meeting_id, title, meeting_at, file_path, confidence, status, created_at)
         VALUES (@meetingId, @title, @meetingAt, '', '', @status, @now)
         ON CONFLICT(meeting_id) DO NOTHING`,
      )
      .run({
        meetingId: meeting.id,
        title: meeting.title,
        meetingAt: meeting.startAt,
        status,
        now: Date.now(),
      });
  }

  /** User declined (or let lapse) the before-prep prompt — don't ask again. */
  markMeetingSkipped(meeting: {
    id: number;
    title: string | null;
    startAt: number | null;
  }): void {
    this.recordHandled(meeting, "skipped");
  }

  /** Prep was accepted but generation failed — don't re-prompt this window. */
  markMeetingFailed(meeting: {
    id: number;
    title: string | null;
    startAt: number | null;
  }): void {
    this.recordHandled(meeting, "failed");
  }

  /** Folder where prep .md artifacts are written. */
  getPrepFolder(): string {
    return path.join(app.getPath("userData"), "meeting-prep");
  }

  /**
   * Persist a prep: write the Markdown artifact to disk and store a lean
   * reference row (path + meeting id + topic + time + confidence) in the DB.
   * Returns the file path (used for the "open detailed view" link). Idempotent
   * per meeting (UNIQUE meeting_id → REPLACE).
   */
  saveMeetingPrep(
    meeting: { id: number; title: string | null; startAt: number | null },
    confidence: string,
    filename: string,
    markdown: string,
  ): { filePath: string } | null {
    if (!this.ensureInit() || !this.db) return null;
    const fs = require("fs") as typeof import("fs");
    const dir = this.getPrepFolder();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, markdown, "utf-8");
    this.db
      .prepare(
        `INSERT INTO meeting_preps (meeting_id, title, meeting_at, file_path, confidence, status, created_at)
         VALUES (@meetingId, @title, @meetingAt, @filePath, @confidence, 'prepped', @now)
         ON CONFLICT(meeting_id) DO UPDATE SET
           title=@title, meeting_at=@meetingAt, file_path=@filePath,
           confidence=@confidence, status='prepped', created_at=@now`,
      )
      .run({
        meetingId: meeting.id,
        title: meeting.title,
        meetingAt: meeting.startAt,
        filePath,
        confidence,
        now: Date.now(),
      });
    return { filePath };
  }

  /**
   * Outbound fetch via Electron's net stack (respects the system/corporate
   * proxy — Node's global fetch does NOT) with a hard timeout so a stalled
   * request fails fast instead of hanging forever. Returned Response satisfies
   * both AuthFetch and GraphFetch consumers (ok/status/json/text).
   */
  private electronFetch(timeoutMs = 30_000) {
    return async (
      url: string,
      init: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      } = {},
    ) => {
      const { net } = require("electron");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await net.fetch(url, {
          method: init.method,
          headers: init.headers,
          body: init.body,
          signal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted) {
          throw new Error(
            `request to ${new URL(url).host} timed out after ${timeoutMs / 1000}s (network/proxy?)`,
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    };
  }

  /**
   * Manual calendar sync: pulls the next SYNC_WINDOW_DAYS from Graph and
   * idempotently ingests into meetings/contacts. Diagnostic trigger for the
   * Connectors tab — the de-risking round-trip that proves the live token →
   * fetch → parse → ingest path. (Scheduler automation is a later step.)
   */
  async syncCalendar(account: string): Promise<SyncResult> {
    if (!this.ensureInit() || !this.tokenStore || !this.db) {
      return { ok: false, error: this.initError ?? "datastore unavailable" };
    }
    const clientId = settingsManager.get("msGraphClientId");
    const tenant = settingsManager.get("msGraphTenant") ?? "organizations";
    if (!clientId) return { ok: false, error: "Set the Entra Client ID first" };

    try {
      const { MsGraphAuth, createAccessTokenProvider } = require("./auth");
      const {
        GraphCalendarClient,
        CalendarIngestor,
        syncCalendar,
      } = require("./connectors/calendar");

      const fetchFn = this.electronFetch();
      const auth = new MsGraphAuth({ clientId, tenant, fetchFn });
      const getAccessToken = createAccessTokenProvider(
        auth,
        this.tokenStore,
        account,
      );
      const client = new GraphCalendarClient({ getAccessToken, fetchFn });
      const ingestor = new CalendarIngestor(this.db);

      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const end = new Date(start.getTime() + SYNC_WINDOW_DAYS * 86_400_000);
      const result = await syncCalendar(
        client,
        ingestor,
        start.toISOString(),
        end.toISOString(),
      );

      const upcoming = this.db
        .prepare(
          "SELECT title, start_at FROM meetings WHERE start_at >= ? ORDER BY start_at LIMIT 5",
        )
        .all(Date.now()) as { title: string | null; start_at: number | null }[];

      audit.log("AGENT", "INFO", "calendar sync complete", {
        account,
        created: result.created,
        updated: result.updated,
        total: result.meetingsTotal,
      });
      return {
        ok: true,
        created: result.created,
        updated: result.updated,
        total: result.meetingsTotal,
        upcoming: upcoming.map((u) => ({
          title: u.title,
          startAt: u.start_at,
        })),
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      audit.log("AGENT", "WARN", "calendar sync failed", { account, error });
      return { ok: false, error };
    }
  }
}

export const agentConnectorService = new AgentConnectorService();
