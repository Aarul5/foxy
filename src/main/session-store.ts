import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import {
  TerminalSession,
  TerminalStatus,
  PersistedSession,
  HookEvent,
  HookEventType,
} from "../shared/types";

const SESSIONS_FILE = "notchy-sessions.json";
const STALE_IDLE_MS = 10 * 60 * 1000; // 10 min without activity for Idle sessions
const STALE_WORKING_MS = 30 * 60 * 1000; // 30 min without activity for Working sessions (likely crashed/orphaned)

/**
 * Only events in this set will auto-create a new session in the store.
 * Informational events (InstructionsLoaded, ConfigChange, CwdChanged,
 * FileChanged, etc.) arrive with a session_id but don't indicate that
 * the user actually started a CLI session — creating sessions from them
 * produced "ghost" rows that inflated the badge count.
 */
const SESSION_CREATING_EVENTS = new Set<string>([
  HookEventType.SessionStart,
  HookEventType.UserPromptSubmit,
  HookEventType.PreToolUse,
  HookEventType.PostToolUse,
  HookEventType.SubagentStart,
  HookEventType.PermissionRequest,
  HookEventType.Elicitation,
  HookEventType.Notification,
]);

type SessionListener = (
  sessions: TerminalSession[],
  activeId: string | null,
) => void;

class SessionStore {
  private sessions: TerminalSession[] = [];
  private activeSessionId: string | null = null;
  private isPinned = false;
  private dismissedProjects = new Set<string>();
  private listeners: SessionListener[] = [];
  private filePath: string;
  /** Map Claude Code session_id → our internal session id */
  private hookSessionMap = new Map<string, string>();
  /** Track last activity per session for stale detection */
  private lastActivity = new Map<string, number>();
  /**
   * Internal session IDs that have a prompt in-flight (UserPromptSubmit
   * received but Stop/SessionEnd not yet fired). Used by getActiveHookSessionIds
   * so the model label stays visible during the thinking phase and for
   * sessions that produce a direct response without any tool calls.
   */
  private pendingPromptSessions = new Set<string>();

  constructor() {
    this.filePath = path.join(app.getPath("userData"), SESSIONS_FILE);
    this.restore();
  }

  getSessions(): TerminalSession[] {
    return [...this.sessions];
  }

  /** Get only active (non-ended) sessions */
  getActiveSessions(): TerminalSession[] {
    return this.sessions.filter(
      (s) => s.status !== TerminalStatus.Idle || this.isRecentlyActive(s.id),
    );
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  getActiveSession(): TerminalSession | undefined {
    return this.sessions.find((s) => s.id === this.activeSessionId);
  }

  getIsPinned(): boolean {
    return this.isPinned;
  }

  setIsPinned(pinned: boolean): void {
    this.isPinned = pinned;
    this.emit();
  }

  /**
   * Process a hook event — auto-creates session if new session_id,
   * updates status based on event type, tracks activity.
   */
  processHookEvent(event: HookEvent): TerminalSession | null {
    const hookSessionId = event.session_id;
    const eventType = event.hook_event_name;

    // Find existing session for this hook session_id
    let internalId = this.hookSessionMap.get(hookSessionId);
    let session = internalId
      ? this.sessions.find((s) => s.id === internalId)
      : undefined;

    // Only AUTO-CREATE sessions for events that represent real activity.
    // Informational events (InstructionsLoaded, ConfigChange, CwdChanged,
    // FileChanged, etc.) would otherwise create "ghost" sessions that
    // inflate the session count without the user ever running anything.
    if (!session) {
      if (!SESSION_CREATING_EVENTS.has(eventType)) {
        // Not a real session start — ignore to avoid ghost sessions.
        // SessionEnd for an unknown session is also ignored (it ended
        // before we ever saw it).
        return null;
      }
      // Auto-create session from hook event
      const projectName = this.extractProjectName(event.cwd);
      session = this.addSession({
        projectName,
        projectPath: event.cwd || "",
        workingDirectory: event.cwd || app.getPath("home"),
      });
      this.hookSessionMap.set(hookSessionId, session.id);
      console.log(
        `[SessionStore] Auto-created session "${session.projectName}" for hook ${hookSessionId.slice(0, 8)} (${eventType})`,
      );
    }

    // Track activity
    this.lastActivity.set(session.id, Date.now());

    // Update status based on event type
    const newStatus = this.eventToStatus(eventType);
    if (newStatus && session.status !== newStatus) {
      // SubagentStop and PostCompact are internal lifecycle events that fire
      // AFTER the main session Stop (e.g. subagents finishing cleanup). They
      // must not re-open a session that has already received Stop/SessionEnd,
      // otherwise the mascot shows "Working" for minutes after the task is done.
      const isInternalEvent =
        eventType === HookEventType.SubagentStop ||
        eventType === HookEventType.PostCompact;
      if (isInternalEvent && session.status === TerminalStatus.Idle) {
        // Late-arriving internal event after session stopped — skip promotion
      } else {
        session.status = newStatus;
        session.hasStarted = true;
      }
    }

    // Update cwd if provided and changed
    if (event.cwd && event.cwd !== session.workingDirectory) {
      session.workingDirectory = event.cwd;
      session.projectName = this.extractProjectName(event.cwd);
    }

    // Mark generation bump on Stop/TaskCompleted
    if (
      eventType === HookEventType.Stop ||
      eventType === HookEventType.TaskCompleted
    ) {
      session.generation++;
    }

    // Track pending prompt sessions (keep model visible during thinking phase).
    // UserPromptSubmit → session enters thinking state; Stop/SessionEnd → done.
    if (eventType === HookEventType.UserPromptSubmit) {
      this.pendingPromptSessions.add(session.id);
    } else if (
      eventType === HookEventType.Stop ||
      eventType === HookEventType.StopFailure ||
      eventType === HookEventType.SessionEnd
    ) {
      this.pendingPromptSessions.delete(session.id);
    }

    // Remove ended sessions after a delay
    if (eventType === HookEventType.SessionEnd) {
      this.hookSessionMap.delete(hookSessionId);
      // Keep session visible for 30s, then clean up
      setTimeout(() => this.removeSessionIfStale(session!.id), 30_000);
    }

    this.emit();
    return session;
  }

  addSession(
    opts: {
      projectName?: string;
      projectPath?: string;
      workingDirectory?: string;
    } = {},
  ): TerminalSession {
    const session: TerminalSession = {
      id: randomUUID(),
      projectName: opts.projectName || `Session ${this.sessions.length + 1}`,
      projectPath: opts.projectPath || "",
      workingDirectory: opts.workingDirectory || app.getPath("home"),
      hasStarted: false,
      status: TerminalStatus.Idle,
      generation: 0,
      createdAt: Date.now(),
    };
    this.sessions.push(session);
    this.activeSessionId = session.id;
    this.lastActivity.set(session.id, Date.now());
    this.persist();
    this.emit();
    return session;
  }

  /**
   * Count of sessions the badge should surface — sessions that are
   * actually doing something (Working / WaitingForInput), not just
   * tracked in the map. Idle sessions are NOT counted because the user
   * doesn't need to see "3" when they only have 1 active prompt running.
   */
  getHookSessionCount(): number {
    return this.sessions.filter(
      (s) =>
        s.hasStarted &&
        (s.status === TerminalStatus.Working ||
          s.status === TerminalStatus.WaitingForInput),
    ).length;
  }

  /** Total tracked sessions (for diagnostics / stale cleanup) */
  getTotalSessionCount(): number {
    return this.hookSessionMap.size;
  }

  /**
   * Return the hook session IDs (= Claude Code session_id = JSONL filename UUID)
   * for every session that is currently Working or WaitingForInput.
   *
   * These IDs are the same string that appears in UsageEntry._sessionKey, so
   * usage-store can correlate JSONL entries to specific active sessions without
   * any new JSONL parsing.
   */
  getActiveHookSessionIds(): string[] {
    const activeInternalIds = new Set(
      this.sessions
        .filter(
          (s) =>
            s.status === TerminalStatus.Working ||
            s.status === TerminalStatus.WaitingForInput,
        )
        .map((s) => s.id),
    );
    // Also include sessions with a prompt in-flight (thinking phase — no tool calls yet)
    for (const id of this.pendingPromptSessions) {
      activeInternalIds.add(id);
    }
    const result: string[] = [];
    for (const [hookId, internalId] of this.hookSessionMap) {
      if (activeInternalIds.has(internalId)) result.push(hookId);
    }
    return result;
  }

  removeSession(id: string): void {
    const session = this.sessions.find((s) => s.id === id);
    if (session?.projectPath) {
      this.dismissedProjects.add(session.projectPath);
    }
    this.pendingPromptSessions.delete(id);
    this.sessions = this.sessions.filter((s) => s.id !== id);
    if (this.activeSessionId === id) {
      this.activeSessionId =
        this.sessions[this.sessions.length - 1]?.id || null;
    }
    this.persist();
    this.emit();
  }

  setActive(id: string): void {
    if (this.sessions.some((s) => s.id === id)) {
      this.activeSessionId = id;
      this.emit();
    }
  }

  updateSession(id: string, updates: Partial<TerminalSession>): void {
    const idx = this.sessions.findIndex((s) => s.id === id);
    if (idx >= 0) {
      this.sessions[idx] = { ...this.sessions[idx], ...updates };
      this.emit();
    }
  }

  updateStatus(id: string, status: TerminalStatus): void {
    this.updateSession(id, { status });
  }

  isDismissed(projectPath: string): boolean {
    return this.dismissedProjects.has(projectPath);
  }

  hasSessionForProject(projectPath: string): boolean {
    return this.sessions.some((s) => s.projectPath === projectPath);
  }

  getAggregateStatus(): TerminalStatus {
    if (this.sessions.some((s) => s.status === TerminalStatus.Working))
      return TerminalStatus.Working;
    if (this.sessions.some((s) => s.status === TerminalStatus.WaitingForInput))
      return TerminalStatus.WaitingForInput;
    if (this.sessions.some((s) => s.status === TerminalStatus.TaskCompleted))
      return TerminalStatus.TaskCompleted;
    return TerminalStatus.Idle;
  }

  /** Clean up stale sessions that have been inactive for too long */
  cleanupStale(): void {
    const now = Date.now();
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => {
      const lastActive = this.lastActivity.get(s.id) || s.createdAt;
      const inactiveMs = now - lastActive;

      // Idle sessions: clean up after 10 min of inactivity
      const isIdleStale =
        s.status === TerminalStatus.Idle && inactiveMs > STALE_IDLE_MS;

      // Working/WaitingForInput sessions: clean up after 30 min
      // (if a session shows "Working" for 30 min with zero events, it's dead)
      const isWorkingStale =
        (s.status === TerminalStatus.Working ||
          s.status === TerminalStatus.WaitingForInput ||
          s.status === TerminalStatus.TaskCompleted) &&
        inactiveMs > STALE_WORKING_MS;

      if (isIdleStale || isWorkingStale) {
        console.log(
          `[SessionStore] Removing stale session "${s.projectName}" (status=${s.status}, inactive=${Math.round(inactiveMs / 1000)}s)`,
        );
        this.lastActivity.delete(s.id);
        this.pendingPromptSessions.delete(s.id);
        // Remove from hook map
        for (const [hookId, internalId] of this.hookSessionMap) {
          if (internalId === s.id) {
            this.hookSessionMap.delete(hookId);
            break;
          }
        }
        return false;
      }
      return true;
    });
    if (this.sessions.length !== before) {
      this.clampActiveSession();
      this.persist();
      this.emit();
    }
  }

  onChange(fn: SessionListener): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  private emit(): void {
    this.listeners.forEach((fn) =>
      fn(this.getSessions(), this.activeSessionId),
    );
  }

  /** Map hook event type to session status */
  private eventToStatus(eventType: string): TerminalStatus | null {
    switch (eventType) {
      // "Working" = actively running a tool. Only PreToolUse/SubagentStart here.
      // UserPromptSubmit and PreCompact drive the "Thinking" state via the
      // isCompacting flag in main.ts — they must NOT also mark the session as
      // Working, otherwise the engine fires Idle→Working AND Working→Thinking
      // within milliseconds (two chained transition videos = visible flicker).
      case HookEventType.PreToolUse:
      case HookEventType.SubagentStart:
        return TerminalStatus.Working;
      case HookEventType.PostToolUse:
      case HookEventType.PostToolUseFailure:
      case HookEventType.PostCompact:
      case HookEventType.SubagentStop:
        // Tool finished — still working (agent is thinking about next step).
        // This keeps the lastActivity timestamp fresh for stale detection.
        return TerminalStatus.Working;
      case HookEventType.PermissionRequest:
      case HookEventType.Elicitation:
        return TerminalStatus.WaitingForInput;
      case HookEventType.Notification:
        // Notifications are informational — don't block or change status
        return null;
      case HookEventType.UserPromptSubmit:
      case HookEventType.PreCompact:
        // Handled via isCompacting flag in main.ts (→ Thinking state).
        // Don't map to a session status here to avoid chained transitions.
        return null;
      case HookEventType.TaskCompleted:
        return TerminalStatus.TaskCompleted;
      case HookEventType.Stop:
      case HookEventType.StopFailure:
      case HookEventType.SessionEnd:
        return TerminalStatus.Idle;
      default:
        return null; // Don't change status for ConfigChange, InstructionsLoaded, etc.
    }
  }

  /** Extract a friendly project name from cwd path */
  private extractProjectName(cwd?: string): string {
    if (!cwd) return `Session ${this.sessions.length + 1}`;
    const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
    return parts[parts.length - 1] || cwd;
  }

  /** Check if a session has been active recently (within stale threshold) */
  private isRecentlyActive(id: string): boolean {
    const lastActive = this.lastActivity.get(id);
    return !!lastActive && Date.now() - lastActive < STALE_IDLE_MS;
  }

  /** Remove a session if it's stale (ended + no recent activity) */
  private removeSessionIfStale(id: string): void {
    const session = this.sessions.find((s) => s.id === id);
    if (!session) return;
    if (session.status === TerminalStatus.Idle && !this.isRecentlyActive(id)) {
      this.removeSession(id);
    }
  }

  /** Ensure activeSessionId points to a valid session */
  private clampActiveSession(): void {
    if (
      this.activeSessionId &&
      !this.sessions.some((s) => s.id === this.activeSessionId)
    ) {
      this.activeSessionId =
        this.sessions[this.sessions.length - 1]?.id || null;
    }
  }

  private persist(): void {
    try {
      const data: PersistedSession[] = this.sessions.map((s) => ({
        id: s.id,
        projectName: s.projectName,
        projectPath: s.projectPath,
        workingDirectory: s.workingDirectory,
      }));
      fs.writeFileSync(this.filePath, JSON.stringify(data, null, 2));
    } catch (err) {
      console.error("Failed to persist sessions:", err);
    }
  }

  private restore(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        // On restore, previous sessions are stale — they came from a prior
        // Notchy run and their Claude Code processes are likely gone.
        // Start fresh instead of inheriting zombie sessions.
        this.sessions = [];
        this.activeSessionId = null;
        // Clear the persisted file so we don't accumulate ghosts
        fs.writeFileSync(this.filePath, "[]");
        console.log("[SessionStore] Cleared persisted sessions on startup");
      }
    } catch {
      // Start fresh
    }
  }
}

export const sessionStore = new SessionStore();
