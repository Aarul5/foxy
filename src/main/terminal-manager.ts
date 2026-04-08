import * as pty from 'node-pty';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { TerminalSession, TerminalStatus } from '../shared/types';
import { sessionStore } from './session-store';
import { settingsManager } from './settings-manager';

interface ManagedTerminal {
  pty: pty.IPty;
  sessionId: string;
  statusDebounceTimer: ReturnType<typeof setTimeout> | null;
  outputBuffer: string;
  onData: (data: string) => void;
}

type DataCallback = (sessionId: string, data: string) => void;

class TerminalManager {
  private terminals = new Map<string, ManagedTerminal>();
  private dataListeners: DataCallback[] = [];

  createTerminal(session: TerminalSession): void {
    if (this.terminals.has(session.id)) return;

    const shell = process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
    const cwd = fs.existsSync(session.workingDirectory) ? session.workingDirectory : os.homedir();

    const ptyProcess = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        LANG: process.env.LANG || 'en_US.UTF-8',
      } as Record<string, string>,
    });

    const managed: ManagedTerminal = {
      pty: ptyProcess,
      sessionId: session.id,
      statusDebounceTimer: null,
      outputBuffer: '',
      onData: () => {},
    };

    managed.onData = (data: string) => {
      managed.outputBuffer += data;
      // Keep buffer manageable
      if (managed.outputBuffer.length > 5000) {
        managed.outputBuffer = managed.outputBuffer.slice(-3000);
      }
      this.dataListeners.forEach((fn) => fn(session.id, data));
      this.debounceStatusCheck(managed);
    };

    ptyProcess.onData(managed.onData);

    ptyProcess.onExit(() => {
      this.terminals.delete(session.id);
      sessionStore.updateStatus(session.id, TerminalStatus.Idle);
    });

    this.terminals.set(session.id, managed);
    sessionStore.updateSession(session.id, { hasStarted: true });

    // Auto-launch Claude if enabled and CLAUDE.md exists
    if (settingsManager.get('claudeIntegration')) {
      const claudeMdPath = path.join(cwd, 'CLAUDE.md');
      if (fs.existsSync(claudeMdPath)) {
        setTimeout(() => {
          ptyProcess.write('claude\r');
        }, 1000);
      }
    }
  }

  write(sessionId: string, data: string): void {
    this.terminals.get(sessionId)?.pty.write(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    try {
      this.terminals.get(sessionId)?.pty.resize(cols, rows);
    } catch {
      // Ignore resize errors on dead processes
    }
  }

  destroy(sessionId: string): void {
    const managed = this.terminals.get(sessionId);
    if (managed) {
      if (managed.statusDebounceTimer) clearTimeout(managed.statusDebounceTimer);
      try {
        managed.pty.kill();
      } catch {
        // Already dead
      }
      this.terminals.delete(sessionId);
    }
  }

  destroyAll(): void {
    for (const [id] of this.terminals) {
      this.destroy(id);
    }
  }

  onData(fn: DataCallback): () => void {
    this.dataListeners.push(fn);
    return () => {
      this.dataListeners = this.dataListeners.filter((l) => l !== fn);
    };
  }

  private debounceStatusCheck(managed: ManagedTerminal): void {
    if (managed.statusDebounceTimer) clearTimeout(managed.statusDebounceTimer);
    managed.statusDebounceTimer = setTimeout(() => {
      const status = this.detectStatus(managed.outputBuffer);
      sessionStore.updateStatus(managed.sessionId, status);
    }, 150);
  }

  private detectStatus(buffer: string): TerminalStatus {
    // Check the last ~500 chars of output
    const recent = buffer.slice(-500);

    // Working: spinner characters or "esc to interrupt"
    if (/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●◦✦⟡∗]/.test(recent) || /esc to interrupt/i.test(recent)) {
      return TerminalStatus.Working;
    }

    // Waiting for input: prompt character or "Esc to cancel"
    if (/[❯›>]\s*$/.test(recent) || /esc to cancel/i.test(recent)) {
      return TerminalStatus.WaitingForInput;
    }

    // Interrupted
    if (/interrupted/i.test(recent)) {
      return TerminalStatus.Interrupted;
    }

    return TerminalStatus.Idle;
  }
}

export const terminalManager = new TerminalManager();
