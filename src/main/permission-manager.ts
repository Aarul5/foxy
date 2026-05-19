import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import {
  PendingPermission,
  PermissionAction,
  PermissionSuggestion,
  ApprovalRecord,
  HookEvent,
} from "../shared/types";
import { audit } from "./audit-logger";

type PermissionListener = (queue: PendingPermission[]) => void;

// Resolvers stored separately (not serializable)
const resolvers = new Map<string, (approved: boolean, output?: any) => void>();

class PermissionManager {
  private queue: PendingPermission[] = [];
  private selectedIndex = 0;
  private listeners: PermissionListener[] = [];
  private history: ApprovalRecord[] = [];
  private historyPath: string;
  private recentHashes = new Map<string, number>(); // hash -> timestamp

  constructor() {
    this.historyPath = path.join(
      app.getPath("userData"),
      "foxy-approval-history.json",
    );
    this.loadHistory();
  }

  addPermission(
    event: HookEvent,
    resolve: (approved: boolean, output?: any) => void,
    projectName?: string,
  ): PendingPermission | null {
    const toolName = event.tool_name || "unknown";
    const toolInput = event.tool_input || {};
    const tool_use_id = event.tool_use_id || "";
    const canonicalHash = this.computeHash(toolName, toolInput);

    // Duplicate detection
    if (tool_use_id && this.queue.some((p) => p.tool_use_id === tool_use_id)) {
      return null;
    }
    const now = Date.now();
    const lastSeen = this.recentHashes.get(canonicalHash);
    if (lastSeen && now - lastSeen < 5000) {
      return null;
    }
    this.recentHashes.set(canonicalHash, now);

    // Derive project name from cwd if not provided
    const resolvedProjectName =
      projectName || this.extractProjectFromCwd(event.cwd) || "Terminal";

    const permission: PendingPermission = {
      id: randomUUID(),
      tool_use_id,
      toolName,
      toolInput,
      inputPreview: this.extractPreview(toolName, toolInput),
      sessionId: event.session_id,
      projectName: resolvedProjectName,
      timestamp: Date.now(),
      canonicalHash,
      suggestions: event.permissionSuggestions || [],
    };

    resolvers.set(permission.id, resolve);
    this.queue.push(permission);
    this.emit();
    return permission;
  }

  approve(id: string, output?: any): boolean {
    const idx = this.queue.findIndex((p) => p.id === id);
    if (idx < 0) return false;

    const permission = this.queue[idx];
    audit.perm("APPROVED", {
      id,
      toolName: permission.toolName,
      projectName: permission.projectName,
    });
    const resolve = resolvers.get(id);
    if (resolve) {
      resolve(true, output);
      resolvers.delete(id);
    }

    this.queue.splice(idx, 1);
    this.recordHistory(permission, PermissionAction.Approve);
    this.clampSelectedIndex();
    this.emit();
    return true;
  }

  deny(id: string): boolean {
    const idx = this.queue.findIndex((p) => p.id === id);
    if (idx < 0) return false;

    const permission = this.queue[idx];
    audit.perm("DENIED", {
      id,
      toolName: permission.toolName,
      projectName: permission.projectName,
    });
    const resolve = resolvers.get(id);
    if (resolve) {
      resolve(false);
      resolvers.delete(id);
    }

    this.queue.splice(idx, 1);
    this.recordHistory(permission, PermissionAction.Deny);
    this.clampSelectedIndex();
    this.emit();
    return true;
  }

  /**
   * Dismiss a pending permission by its tool_use_id.
   * Used when Claude Code resolves the permission internally (user clicked Allow
   * in Claude's own UI) before Foxy could respond — the stale alert must be
   * removed so it doesn't linger in the bubble after Claude has already proceeded.
   * Resolves the callback as approved (fail-open, since Claude already allowed it).
   */
  dismissByToolUseId(toolUseId: string): boolean {
    if (!toolUseId) return false;
    const idx = this.queue.findIndex((p) => p.tool_use_id === toolUseId);
    if (idx < 0) return false;
    const permission = this.queue[idx];
    const resolve = resolvers.get(permission.id);
    if (resolve) {
      resolve(true); // fail-open — Claude already approved it
      resolvers.delete(permission.id);
    }
    this.queue.splice(idx, 1);
    this.clampSelectedIndex();
    this.emit();
    return true;
  }

  /** Clear all pending permissions (user acted in terminal) */
  clearAll(): void {
    for (const p of this.queue) {
      const resolve = resolvers.get(p.id);
      if (resolve) {
        resolve(true); // Resolve as approved (doesn't matter — not connected to Claude Code)
        resolvers.delete(p.id);
      }
    }
    this.queue = [];
    this.selectedIndex = 0;
    this.emit();
  }

  defer(id: string): boolean {
    const idx = this.queue.findIndex((p) => p.id === id);
    if (idx < 0) return false;

    // Move to bottom of queue
    const [permission] = this.queue.splice(idx, 1);
    this.queue.push(permission);
    this.clampSelectedIndex();
    this.emit();
    return true;
  }

  approveSelected(output?: any): boolean {
    const current = this.getSelected();
    return current ? this.approve(current.id, output) : false;
  }

  denySelected(): boolean {
    const current = this.getSelected();
    return current ? this.deny(current.id) : false;
  }

  deferSelected(): boolean {
    const current = this.getSelected();
    return current ? this.defer(current.id) : false;
  }

  selectByIndex(index: number): void {
    if (index >= 0 && index < this.queue.length) {
      this.selectedIndex = index;
      this.emit();
    }
  }

  getQueue(): PendingPermission[] {
    return [...this.queue];
  }

  getSelected(): PendingPermission | null {
    return this.queue[this.selectedIndex] || null;
  }

  getSelectedIndex(): number {
    return this.selectedIndex;
  }

  hasPending(): boolean {
    return this.queue.length > 0;
  }

  getHistory(): ApprovalRecord[] {
    return [...this.history];
  }

  onChange(fn: PermissionListener): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  // Clean up expired connections (e.g., when Claude Code disconnects)
  cleanupExpired(): void {
    const before = this.queue.length;
    this.queue = this.queue.filter((p) => {
      const resolve = resolvers.get(p.id);
      if (!resolve) {
        resolvers.delete(p.id);
        return false;
      }
      return true;
    });
    if (this.queue.length !== before) {
      this.clampSelectedIndex();
      this.emit();
    }
  }

  private extractPreview(toolName: string, input: Record<string, any>): string {
    const maxLen = 60;
    const truncate = (s: string) =>
      s.length > maxLen ? s.slice(0, maxLen) + "..." : s;

    // For file paths, show just the filename
    const shortenPath = (p: string) => {
      const parts = p.replace(/\\/g, "/").split("/");
      return parts.length > 2 ? ".../" + parts.slice(-2).join("/") : p;
    };

    switch (toolName) {
      case "Bash":
        return truncate(input.command || "");
      case "Edit":
      case "Write":
      case "Read":
        return truncate(shortenPath(input.file_path || ""));
      case "AskUserQuestion":
        if (Array.isArray(input.questions) && input.questions.length > 0) {
          return truncate(input.questions[0].question || "");
        }
        return truncate(JSON.stringify(input));
      case "Glob":
        return truncate(input.pattern || "");
      case "Grep":
        return truncate(input.pattern || "");
      default: {
        // First string value as fallback
        for (const val of Object.values(input)) {
          if (typeof val === "string" && val.length > 0) {
            return truncate(val);
          }
        }
        return truncate(JSON.stringify(input));
      }
    }
  }

  private extractProjectFromCwd(cwd?: string): string | null {
    if (!cwd) return null;
    const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
    return parts[parts.length - 1] || null;
  }

  private computeHash(toolName: string, input: Record<string, any>): string {
    const canonical = toolName + "|" + JSON.stringify(input);
    return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  }

  private clampSelectedIndex(): void {
    if (this.selectedIndex >= this.queue.length) {
      this.selectedIndex = Math.max(0, this.queue.length - 1);
    }
  }

  private emit(): void {
    const queue = this.getQueue();
    this.listeners.forEach((fn) => fn(queue));
  }

  private recordHistory(
    permission: PendingPermission,
    action: PermissionAction,
  ): void {
    this.history.push({
      id: permission.id,
      toolName: permission.toolName,
      action,
      sessionId: permission.sessionId,
      timestamp: Date.now(),
      inputPreview: permission.inputPreview,
    });

    // Keep last 500 entries
    if (this.history.length > 500) {
      this.history = this.history.slice(-500);
    }

    this.persistHistory();
  }

  private persistHistory(): void {
    try {
      fs.writeFileSync(this.historyPath, JSON.stringify(this.history, null, 2));
    } catch (err) {
      console.error("[PermissionManager] Failed to persist history:", err);
    }
  }

  private loadHistory(): void {
    try {
      if (fs.existsSync(this.historyPath)) {
        this.history = JSON.parse(fs.readFileSync(this.historyPath, "utf-8"));
      }
    } catch {
      this.history = [];
    }
  }
}

export const permissionManager = new PermissionManager();
