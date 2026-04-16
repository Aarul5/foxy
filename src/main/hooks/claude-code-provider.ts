import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { CliProvider, HookEventType } from "../../shared/types";
import { HookProvider, HookProviderStatus } from "./hook-provider";

const CLAUDE_DIR = path.join(os.homedir(), ".claude");
const SETTINGS_FILE = path.join(CLAUDE_DIR, "settings.json");
const HOOK_SCRIPT = path.join(CLAUDE_DIR, "notchy-hook-sender.sh");
const HOOK_SCRIPT_OLD = path.join(CLAUDE_DIR, "notchy-hook-sender.ps1");
const BACKUP_SUFFIX = ".notchy-backup";

// All hook event types that Claude Code supports
const HOOK_EVENTS: string[] = [
  HookEventType.PreToolUse,
  HookEventType.PostToolUse,
  HookEventType.PostToolUseFailure,
  HookEventType.PermissionRequest,
  HookEventType.Notification,
  HookEventType.SubagentStart,
  HookEventType.SubagentStop,
  HookEventType.Stop,
  HookEventType.StopFailure,
  HookEventType.PreCompact,
  HookEventType.PostCompact,
  HookEventType.SessionStart,
  HookEventType.SessionEnd,
  HookEventType.TaskCompleted,
  HookEventType.UserPromptSubmit,
  HookEventType.AssistantResponse,
];

// PermissionRequest needs a longer timeout since it blocks until user decides
const BLOCKING_EVENTS = new Set([HookEventType.PermissionRequest]);

class ClaudeCodeProvider implements HookProvider {
  readonly providerId = CliProvider.ClaudeCode;
  readonly displayName = "Claude Code";

  install(port: number): boolean {
    try {
      if (!fs.existsSync(CLAUDE_DIR)) {
        fs.mkdirSync(CLAUDE_DIR, { recursive: true });
      }

      // Always write/update the hook script with current port
      this.writeHookScript(port);

      // Clean up old PowerShell script if it exists
      if (fs.existsSync(HOOK_SCRIPT_OLD)) {
        try {
          fs.unlinkSync(HOOK_SCRIPT_OLD);
        } catch {
          /* ignore */
        }
      }

      // Read existing settings or create new
      let settings: any = {};
      if (fs.existsSync(SETTINGS_FILE)) {
        const existing = fs.readFileSync(SETTINGS_FILE, "utf-8");
        fs.writeFileSync(SETTINGS_FILE + BACKUP_SUFFIX, existing);
        try {
          settings = JSON.parse(existing);
        } catch {
          settings = {};
        }
      }

      if (!settings.hooks) {
        settings.hooks = {};
      }

      // First: remove any old powershell-based notchy hooks
      for (const eventType of Object.keys(settings.hooks)) {
        if (Array.isArray(settings.hooks[eventType])) {
          settings.hooks[eventType] = settings.hooks[eventType].filter(
            (entry: any) =>
              !entry.hooks?.some((h: any) =>
                h.command?.includes("notchy-hook-sender.ps1"),
              ),
          );
        }
      }

      // Add bash-based notchy hook entries
      const hookCommand = "bash ~/.claude/notchy-hook-sender.sh";
      for (const eventType of HOOK_EVENTS) {
        if (!settings.hooks[eventType]) {
          settings.hooks[eventType] = [];
        }

        const hookArray = settings.hooks[eventType] as any[];
        const hasNotchy = hookArray.some((entry: any) =>
          entry.hooks?.some((h: any) =>
            h.command?.includes("notchy-hook-sender.sh"),
          ),
        );

        if (!hasNotchy) {
          const timeout = BLOCKING_EVENTS.has(eventType as HookEventType)
            ? 120
            : 10;
          hookArray.push({
            matcher: "",
            hooks: [
              {
                type: "command",
                command: hookCommand,
                timeout,
              },
            ],
          });
        }
      }

      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
      console.log(
        "[ClaudeCodeProvider] Hooks installed (bash, port " + port + ")",
      );
      return true;
    } catch (err) {
      console.error("[ClaudeCodeProvider] Failed to install hooks:", err);
      return false;
    }
  }

  /** Update just the port in the hook script without touching settings.json */
  updatePort(port: number): void {
    this.writeHookScript(port);
    console.log("[ClaudeCodeProvider] Hook script updated to port " + port);
  }

  uninstall(): boolean {
    try {
      if (!fs.existsSync(SETTINGS_FILE)) return true;

      const settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
      if (!settings.hooks) return true;

      for (const eventType of Object.keys(settings.hooks)) {
        if (Array.isArray(settings.hooks[eventType])) {
          settings.hooks[eventType] = settings.hooks[eventType].filter(
            (entry: any) =>
              !entry.hooks?.some((h: any) =>
                h.command?.includes("notchy-hook-sender"),
              ),
          );
          if (settings.hooks[eventType].length === 0) {
            delete settings.hooks[eventType];
          }
        }
      }

      if (Object.keys(settings.hooks).length === 0) {
        delete settings.hooks;
      }

      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));

      // Remove hook scripts
      for (const script of [HOOK_SCRIPT, HOOK_SCRIPT_OLD]) {
        if (fs.existsSync(script)) {
          try {
            fs.unlinkSync(script);
          } catch {
            /* ignore */
          }
        }
      }

      console.log("[ClaudeCodeProvider] Hooks uninstalled");
      return true;
    } catch (err) {
      console.error("[ClaudeCodeProvider] Failed to uninstall hooks:", err);
      return false;
    }
  }

  isInstalled(): boolean {
    try {
      if (!fs.existsSync(SETTINGS_FILE)) return false;
      const settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
      if (!settings.hooks) return false;

      return Object.values(settings.hooks).some(
        (entries: any) =>
          Array.isArray(entries) &&
          entries.some((entry: any) =>
            entry.hooks?.some((h: any) =>
              h.command?.includes("notchy-hook-sender"),
            ),
          ),
      );
    } catch {
      return false;
    }
  }

  reinstall(port: number): boolean {
    this.uninstall();
    return this.install(port);
  }

  getStatus(): HookProviderStatus {
    return {
      installed: this.isInstalled(),
      scriptExists: fs.existsSync(HOOK_SCRIPT),
      configExists: fs.existsSync(SETTINGS_FILE),
    };
  }

  private writeHookScript(port: number): void {
    const script = `#!/usr/bin/env bash
# Notchy Hook Sender — sends Claude Code hook events to Notchy desktop app
# Auto-generated by Notchy. Do not edit manually.

PORT=${port}
URL="http://127.0.0.1:\${PORT}/hook"

# Read event JSON from stdin
BODY=$(cat)

if [ -z "$BODY" ]; then
  exit 0
fi

# Check if this is a PermissionRequest (blocking)
if echo "$BODY" | grep -q '"PermissionRequest"'; then
  # Blocking: wait for user decision (up to 120 seconds)
  RESPONSE=$(curl -s -X POST "$URL" \\
    -H "Content-Type: application/json" \\
    -d "$BODY" \\
    --max-time 120 2>/dev/null)

  if [ $? -ne 0 ]; then
    exit 0
  fi

  if echo "$RESPONSE" | grep -q '"deny"'; then
    exit 2
  fi

  echo "$RESPONSE"
  exit 0
else
  # Fire and forget (5 second timeout)
  curl -s -X POST "$URL" \\
    -H "Content-Type: application/json" \\
    -d "$BODY" \\
    --max-time 5 >/dev/null 2>&1 &
  exit 0
fi
`;
    fs.writeFileSync(HOOK_SCRIPT, script, { encoding: "utf-8", mode: 0o755 });
  }
}

export const claudeCodeProvider = new ClaudeCodeProvider();
