import { app, Notification } from "electron";
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import {
  NotificationItem,
  NotificationPriority,
  HookEvent,
  HookEventType,
} from "../shared/types";

const MAX_NOTIFICATIONS = 500;
const PERSIST_DEBOUNCE_MS = 5000;

type NotificationListener = (
  items: NotificationItem[],
  unreadCount: number,
) => void;

class NotificationStore {
  private items: NotificationItem[] = [];
  private listeners: NotificationListener[] = [];
  private filePath: string;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.filePath = path.join(
      app.getPath("userData"),
      "foxy-notifications.json",
    );
    this.load();
  }

  addFromHookEvent(event: HookEvent): NotificationItem | null {
    const eventType = event.hook_event_name;
    const { priority, color, title, body } = this.classifyEvent(
      eventType,
      event,
    );

    if (!title) return null; // Skip unclassified events

    const item: NotificationItem = {
      id: randomUUID(),
      type: eventType,
      priority,
      title,
      body,
      timestamp: Date.now(),
      read: false,
      color,
      sessionId: event.session_id,
    };

    this.items.unshift(item);

    // FIFO eviction
    if (this.items.length > MAX_NOTIFICATIONS) {
      this.items = this.items.slice(0, MAX_NOTIFICATIONS);
    }

    this.schedulePersist();
    this.emit();

    // OS native notification for high-priority items
    if (priority === "high" && Notification.isSupported()) {
      new Notification({
        title: item.title,
        body: item.body,
        silent: false,
      }).show();
    }

    return item;
  }

  /**
   * Agent → user entry point (not tied to a Claude Code hook event). Lets
   * scheduler-driven features (meeting prep, digests, triage) surface items.
   * Routed here via the InteractionBroker's NotificationChannel.
   */
  addItem(input: {
    title: string;
    body?: string;
    priority?: NotificationPriority;
    color?: string;
    source?: string;
    filePath?: string;
  }): NotificationItem {
    const item: NotificationItem = {
      id: randomUUID(),
      type: input.source ?? "agent",
      priority: input.priority ?? "normal",
      title: input.title,
      body: input.body ?? "",
      timestamp: Date.now(),
      read: false,
      color: input.color ?? "#6c63ff",
      filePath: input.filePath,
    };
    this.items.unshift(item);
    if (this.items.length > MAX_NOTIFICATIONS) {
      this.items = this.items.slice(0, MAX_NOTIFICATIONS);
    }
    this.schedulePersist();
    this.emit();
    if (item.priority === "high" && Notification.isSupported()) {
      new Notification({
        title: item.title,
        body: item.body,
        silent: false,
      }).show();
    }
    return item;
  }

  markRead(id: string): void {
    const item = this.items.find((n) => n.id === id);
    if (item && !item.read) {
      item.read = true;
      this.schedulePersist();
      this.emit();
    }
  }

  markAllRead(): void {
    let changed = false;
    for (const item of this.items) {
      if (!item.read) {
        item.read = true;
        changed = true;
      }
    }
    if (changed) {
      this.schedulePersist();
      this.emit();
    }
  }

  clearAll(): void {
    this.items = [];
    this.schedulePersist();
    this.emit();
  }

  getAll(): NotificationItem[] {
    return [...this.items];
  }

  getUnreadCount(): number {
    return this.items.filter((n) => !n.read).length;
  }

  onChange(fn: NotificationListener): () => void {
    this.listeners.push(fn);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    };
  }

  private classifyEvent(
    eventType: string,
    event: HookEvent,
  ): {
    priority: NotificationPriority;
    color: string;
    title: string;
    body: string;
  } {
    switch (eventType) {
      case HookEventType.PermissionRequest:
        return {
          priority: "high",
          color: "#f59e0b", // orange
          title: "Permission Request",
          body: `${event.tool_name || "Tool"} needs approval`,
        };

      case HookEventType.SessionStart:
        return {
          priority: "low",
          color: "#22c55e", // green
          title: "Session Started",
          body: `Session in ${event.cwd || "unknown"}`,
        };

      case HookEventType.SessionEnd:
        return {
          priority: "low",
          color: "#ef4444", // red
          title: "Session Ended",
          body: `Session ${event.session_id?.slice(0, 8) || ""}`,
        };

      case HookEventType.TaskCompleted:
        return {
          priority: "normal",
          color: "#22c55e", // green
          title: "Task Completed",
          body: event.message || "A task has completed",
        };

      case HookEventType.PostToolUseFailure:
        return {
          priority: "normal",
          color: "#ef4444", // red
          title: "Tool Failed",
          body: `${event.tool_name || "Tool"} failed`,
        };

      case HookEventType.Notification:
        return {
          priority: "normal",
          color: "#f59e0b", // orange
          title: "Notification",
          body: event.message || "Claude Code notification",
        };

      case HookEventType.SubagentStart:
        return {
          priority: "low",
          color: "#a855f7", // purple
          title: "Subagent Started",
          body: `Agent ${event.agent_id?.slice(0, 8) || ""} spawned`,
        };

      case HookEventType.SubagentStop:
        return {
          priority: "low",
          color: "#6366f1", // blue
          title: "Subagent Stopped",
          body: `Agent ${event.agent_id?.slice(0, 8) || ""} finished`,
        };

      case HookEventType.PreToolUse:
        return {
          priority: "low",
          color: "#a855f7", // purple
          title: `Tool: ${event.tool_name || "unknown"}`,
          body: "Executing...",
        };

      case HookEventType.PostToolUse:
        return {
          priority: "low",
          color: "#a855f7", // purple
          title: `Tool: ${event.tool_name || "unknown"}`,
          body: "Completed",
        };

      case HookEventType.Stop:
        return {
          priority: "normal",
          color: "#3b82f6", // blue
          title: "Generation Stopped",
          body: event.message || "Claude stopped generating",
        };

      case HookEventType.PreCompact:
        return {
          priority: "low",
          color: "#6b7280", // gray
          title: "Compacting Context",
          body: "Trimming conversation context...",
        };

      case HookEventType.PostCompact:
        return {
          priority: "low",
          color: "#6b7280", // gray
          title: "Context Compacted",
          body: "Context trimming complete",
        };

      default:
        return {
          priority: "low",
          color: "#6b7280",
          title: eventType,
          body: event.message || "",
        };
    }
  }

  private emit(): void {
    const items = this.getAll();
    const unread = this.getUnreadCount();
    this.listeners.forEach((fn) => fn(items, unread));
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persist();
      this.persistTimer = null;
    }, PERSIST_DEBOUNCE_MS);
  }

  private persist(): void {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.items, null, 2));
    } catch (err) {
      console.error("[NotificationStore] Failed to persist:", err);
    }
  }

  private load(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        this.items = JSON.parse(fs.readFileSync(this.filePath, "utf-8"));
      }
    } catch {
      this.items = [];
    }
  }
}

export const notificationStore = new NotificationStore();
