import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { TerminalSession, TerminalStatus, PersistedSession } from '../shared/types';

const SESSIONS_FILE = 'notchy-sessions.json';

type SessionListener = (sessions: TerminalSession[], activeId: string | null) => void;

class SessionStore {
  private sessions: TerminalSession[] = [];
  private activeSessionId: string | null = null;
  private isPinned = false;
  private dismissedProjects = new Set<string>();
  private listeners: SessionListener[] = [];
  private filePath: string;

  constructor() {
    this.filePath = path.join(app.getPath('userData'), SESSIONS_FILE);
    this.restore();
  }

  getSessions(): TerminalSession[] {
    return [...this.sessions];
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

  addSession(opts: { projectName?: string; projectPath?: string; workingDirectory?: string } = {}): TerminalSession {
    const session: TerminalSession = {
      id: randomUUID(),
      projectName: opts.projectName || `Session ${this.sessions.length + 1}`,
      projectPath: opts.projectPath || '',
      workingDirectory: opts.workingDirectory || app.getPath('home'),
      hasStarted: false,
      status: TerminalStatus.Idle,
      generation: 0,
      createdAt: Date.now(),
    };
    this.sessions.push(session);
    this.activeSessionId = session.id;
    this.persist();
    this.emit();
    return session;
  }

  removeSession(id: string): void {
    const session = this.sessions.find((s) => s.id === id);
    if (session?.projectPath) {
      this.dismissedProjects.add(session.projectPath);
    }
    this.sessions = this.sessions.filter((s) => s.id !== id);
    if (this.activeSessionId === id) {
      this.activeSessionId = this.sessions[this.sessions.length - 1]?.id || null;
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
    if (this.sessions.some((s) => s.status === TerminalStatus.Working)) return TerminalStatus.Working;
    if (this.sessions.some((s) => s.status === TerminalStatus.WaitingForInput)) return TerminalStatus.WaitingForInput;
    if (this.sessions.some((s) => s.status === TerminalStatus.TaskCompleted)) return TerminalStatus.TaskCompleted;
    return TerminalStatus.Idle;
  }

  onChange(fn: SessionListener): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn(this.getSessions(), this.activeSessionId));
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
      console.error('Failed to persist sessions:', err);
    }
  }

  private restore(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const data: PersistedSession[] = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
        this.sessions = data.map((p) => ({
          ...p,
          hasStarted: false,
          status: TerminalStatus.Idle,
          generation: 0,
          createdAt: Date.now(),
        }));
        if (this.sessions.length > 0) {
          this.activeSessionId = this.sessions[0].id;
        }
      }
    } catch {
      // Start fresh
    }
  }
}

export const sessionStore = new SessionStore();
