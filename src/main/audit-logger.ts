import { app } from "electron";
import * as fs from "fs";
import * as path from "path";

/**
 * Comprehensive audit logger for Notchy.
 * Writes ALL app events to a timestamped log file in the userData directory.
 * Log file: %APPDATA%/notchy/audit-YYYY-MM-DD.log
 *
 * Categories:
 *   WINDOW   — create, show, hide, destroy, move, resize, recreate
 *   URL      — loadURL attempts, success, failure
 *   MASCOT   — state transitions, input changes, config loads
 *   HOOK     — incoming hook events from Claude Code
 *   PERM     — permission requests, approvals, denials
 *   IPC      — inter-process communication calls
 *   RENDER   — renderer-side events (piped via console-message)
 *   TRAY     — tray icon events
 *   APP      — app lifecycle (ready, quit, errors)
 *   SETTINGS — settings changes
 */

type LogLevel = "INFO" | "WARN" | "ERROR" | "DEBUG";

class AuditLogger {
  private logStream: fs.WriteStream | null = null;
  private logFilePath: string = "";
  private buffer: string[] = [];
  private initialized = false;

  /**
   * Initialize the logger. Must be called after app.whenReady()
   * because app.getPath('userData') may not be available before that.
   */
  init(): void {
    if (this.initialized) return;

    try {
      const logDir = path.join(app.getPath("userData"), "logs");
      if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true });
      }

      const today = new Date().toISOString().split("T")[0];
      this.logFilePath = path.join(logDir, `audit-${today}.log`);

      this.logStream = fs.createWriteStream(this.logFilePath, { flags: "a" });
      this.initialized = true;

      // Flush any buffered messages from before init
      for (const msg of this.buffer) {
        this.logStream.write(msg);
      }
      this.buffer = [];

      // Write header
      this.log("APP", "INFO", "Audit logger initialized", {
        logFile: this.logFilePath,
        userData: app.getPath("userData"),
        appVersion: app.getVersion(),
        electronVersion: process.versions.electron,
        platform: process.platform,
        arch: process.arch,
        isPackaged: app.isPackaged,
        pid: process.pid,
      });
    } catch (err) {
      console.error("[AuditLogger] Failed to initialize:", err);
    }
  }

  /**
   * Write a log entry.
   * @param category - Event category (WINDOW, URL, MASCOT, etc.)
   * @param level - Log level
   * @param message - Human-readable message
   * @param data - Optional structured data
   */
  log(
    category: string,
    level: LogLevel,
    message: string,
    data?: Record<string, any>,
  ): void {
    const timestamp = new Date().toISOString();
    const dataStr = data ? " " + JSON.stringify(data) : "";
    const line = `[${timestamp}] [${level}] [${category}] ${message}${dataStr}\n`;

    if (this.logStream && this.initialized) {
      this.logStream.write(line);
    } else {
      // Buffer before init
      this.buffer.push(line);
    }

    // Also output to console for real-time visibility during dev
    if (level === "ERROR") {
      console.error(`[AUDIT] ${line.trimEnd()}`);
    } else if (level === "WARN") {
      console.warn(`[AUDIT] ${line.trimEnd()}`);
    }
  }

  // ─── Convenience methods by category ────────────────────────

  window(message: string, data?: Record<string, any>): void {
    this.log("WINDOW", "INFO", message, data);
  }

  url(message: string, data?: Record<string, any>): void {
    this.log("URL", "INFO", message, data);
  }

  urlError(message: string, data?: Record<string, any>): void {
    this.log("URL", "ERROR", message, data);
  }

  mascot(message: string, data?: Record<string, any>): void {
    this.log("MASCOT", "INFO", message, data);
  }

  hook(message: string, data?: Record<string, any>): void {
    this.log("HOOK", "INFO", message, data);
  }

  perm(message: string, data?: Record<string, any>): void {
    this.log("PERM", "INFO", message, data);
  }

  ipc(message: string, data?: Record<string, any>): void {
    this.log("IPC", "INFO", message, data);
  }

  render(message: string, data?: Record<string, any>): void {
    this.log("RENDER", "INFO", message, data);
  }

  tray(message: string, data?: Record<string, any>): void {
    this.log("TRAY", "INFO", message, data);
  }

  appEvent(message: string, data?: Record<string, any>): void {
    this.log("APP", "INFO", message, data);
  }

  appError(message: string, data?: Record<string, any>): void {
    this.log("APP", "ERROR", message, data);
  }

  settings(message: string, data?: Record<string, any>): void {
    this.log("SETTINGS", "INFO", message, data);
  }

  /**
   * Get the path to the current log file.
   */
  getLogFilePath(): string {
    return this.logFilePath;
  }

  /**
   * Flush and close the log stream.
   */
  close(): void {
    if (this.logStream) {
      this.log("APP", "INFO", "Audit logger shutting down");
      this.logStream.end();
      this.logStream = null;
    }
  }
}

export const audit = new AuditLogger();
