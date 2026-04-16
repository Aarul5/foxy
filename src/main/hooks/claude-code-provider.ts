import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { CliProvider, HookEventType } from "../../shared/types";
import { HookProvider, HookProviderStatus } from "./hook-provider";

const CLAUDE_DIR = path.join(os.homedir(), ".claude");
const SETTINGS_FILE = path.join(CLAUDE_DIR, "settings.json");
const HOOK_SCRIPT = path.join(CLAUDE_DIR, "notchy-hook-sender.mjs");
const HOOK_SCRIPT_LEGACY_SH = path.join(CLAUDE_DIR, "notchy-hook-sender.sh");
const HOOK_SCRIPT_LEGACY_PS1 = path.join(CLAUDE_DIR, "notchy-hook-sender.ps1");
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

      // Clean up legacy scripts (bash .sh and PowerShell .ps1)
      for (const legacy of [HOOK_SCRIPT_LEGACY_SH, HOOK_SCRIPT_LEGACY_PS1]) {
        if (fs.existsSync(legacy)) {
          try {
            fs.unlinkSync(legacy);
          } catch {
            /* ignore */
          }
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

      // Remove any old notchy hooks (bash .sh or PowerShell .ps1 based)
      for (const eventType of Object.keys(settings.hooks)) {
        if (Array.isArray(settings.hooks[eventType])) {
          settings.hooks[eventType] = settings.hooks[eventType].filter(
            (entry: any) =>
              !entry.hooks?.some((h: any) =>
                h.command?.includes("notchy-hook-sender"),
              ),
          );
        }
      }

      // Add Node.js-based notchy hook entries (works in both CLI and Desktop)
      const hookCommand = `node "${HOOK_SCRIPT.replace(/\\/g, "/")}"`;

      for (const eventType of HOOK_EVENTS) {
        if (!settings.hooks[eventType]) {
          settings.hooks[eventType] = [];
        }

        const hookArray = settings.hooks[eventType] as any[];
        const hasNotchy = hookArray.some((entry: any) =>
          entry.hooks?.some((h: any) =>
            h.command?.includes("notchy-hook-sender"),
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

      // Remove all hook script variants
      for (const script of [HOOK_SCRIPT, HOOK_SCRIPT_LEGACY_SH, HOOK_SCRIPT_LEGACY_PS1]) {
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
    // Node.js hook sender — works cross-platform (CLI + Desktop + Windows + Mac + Linux)
    const script = `#!/usr/bin/env node
// Notchy Hook Sender — sends Claude Code hook events to Notchy desktop app
// Auto-generated by Notchy. Do not edit manually.
import { request } from "node:http";

const PORT = ${port};
const URL = \`http://127.0.0.1:\${PORT}/hook\`;

// Read JSON from stdin
let body = "";
process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk) => (body += chunk));
process.stdin.on("end", () => {
  if (!body.trim()) process.exit(0);

  const isBlocking = body.includes('"PermissionRequest"');
  const timeout = isBlocking ? 120000 : 5000;

  const urlObj = new globalThis.URL(URL);
  const req = request(
    {
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      timeout,
    },
    (res) => {
      if (!isBlocking) process.exit(0);

      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        if (data.includes('"deny"')) {
          process.exit(2);
        }
        process.stdout.write(data);
        process.exit(0);
      });
    },
  );

  req.on("error", () => process.exit(0));
  req.on("timeout", () => { req.destroy(); process.exit(0); });
  req.write(body);
  req.end();

  // For fire-and-forget events, don't wait for response
  if (!isBlocking) {
    setTimeout(() => process.exit(0), 200);
  }
});
`;
    fs.writeFileSync(HOOK_SCRIPT, script, { encoding: "utf-8", mode: 0o755 });
  }
}

export const claudeCodeProvider = new ClaudeCodeProvider();
