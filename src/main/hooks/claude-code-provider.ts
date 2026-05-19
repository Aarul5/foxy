import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import { CliProvider, HookEventType, HookRuntime } from "../../shared/types";
import { HookProvider, HookProviderStatus } from "./hook-provider";
import { settingsManager } from "../settings-manager";

/**
 * Resolve the absolute path to the node executable.
 * Uses `where node` (Windows) / `which node` (Unix) so the hook command
 * works in environments with a restricted PATH — e.g. Claude Code Desktop
 * co-work teammate processes that don't inherit the user's NVM PATH.
 */
function resolveNodePath(): string {
  try {
    const cmd = process.platform === "win32" ? "where node" : "which node";
    const result = execSync(cmd, { encoding: "utf-8", timeout: 3000 })
      .trim()
      .split(/\r?\n/)[0] // take the first result on Windows (where can return multiple)
      .trim();
    if (result && fs.existsSync(result)) return result.replace(/\\/g, "/");
  } catch {
    // fall through
  }
  return "node"; // safe fallback
}

const CLAUDE_DIR = path.join(os.homedir(), ".claude");
const SETTINGS_FILE = path.join(CLAUDE_DIR, "settings.json");
const HOOK_SCRIPT_MJS = path.join(CLAUDE_DIR, "foxy-hook-sender.mjs");
const HOOK_SCRIPT_PS1 = path.join(CLAUDE_DIR, "foxy-hook-sender.ps1");
const HOOK_SCRIPT_SH = path.join(CLAUDE_DIR, "foxy-hook-sender.sh");
const BACKUP_SUFFIX = ".foxy-backup";

// All hook event types that Claude Code supports (per v2.1 docs)
const HOOK_EVENTS: string[] = [
  HookEventType.PreToolUse,
  HookEventType.PostToolUse,
  HookEventType.PostToolUseFailure,
  HookEventType.PermissionRequest,
  HookEventType.PermissionDenied,
  HookEventType.Notification,
  HookEventType.UserPromptSubmit,
  HookEventType.SessionStart,
  HookEventType.SessionEnd,
  HookEventType.Stop,
  HookEventType.StopFailure,
  HookEventType.SubagentStart,
  HookEventType.SubagentStop,
  HookEventType.TeammateIdle,
  HookEventType.TaskCreated,
  HookEventType.TaskCompleted,
  HookEventType.PreCompact,
  HookEventType.PostCompact,
  HookEventType.Elicitation,
  HookEventType.ElicitationResult,
  HookEventType.Setup,
  HookEventType.ConfigChange,
  HookEventType.InstructionsLoaded,
  HookEventType.CwdChanged,
  HookEventType.FileChanged,
  HookEventType.WorktreeCreate,
  HookEventType.WorktreeRemove,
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

      // Write ALL hook script variants (.mjs, .ps1, .sh) so switching the
      // runtime in settings only requires rewriting the command string —
      // no file re-creation, no reinstall.
      this.writeHookScript(port);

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

      // Remove any old foxy/notchy hooks (any runtime — mjs/ps1/sh).
      // Match both "foxy-hook-sender" (current name) and "notchy-hook-sender"
      // (legacy name before the rename) so reinstalls don't leave duplicates.
      for (const eventType of Object.keys(settings.hooks)) {
        if (Array.isArray(settings.hooks[eventType])) {
          settings.hooks[eventType] = settings.hooks[eventType].filter(
            (entry: any) =>
              !entry.hooks?.some(
                (h: any) =>
                  h.command?.includes("foxy-hook-sender") ||
                  h.command?.includes("notchy-hook-sender"),
              ),
          );
        }
      }

      // Pick the command based on the user's chosen runtime.
      //   node       → requires Node.js on PATH
      //   powershell → uses built-in Windows PowerShell, no deps
      const runtime: HookRuntime =
        (settingsManager.get("hookRuntime") as HookRuntime) || "node";
      const hookCommand = this.buildCommand(runtime);

      for (const eventType of HOOK_EVENTS) {
        if (!settings.hooks[eventType]) {
          settings.hooks[eventType] = [];
        }

        const hookArray = settings.hooks[eventType] as any[];
        const hasNotchy = hookArray.some((entry: any) =>
          entry.hooks?.some((h: any) =>
            h.command?.includes("foxy-hook-sender"),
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
        `[ClaudeCodeProvider] Hooks installed (runtime=${runtime}, port=${port})`,
      );
      return true;
    } catch (err) {
      console.error("[ClaudeCodeProvider] Failed to install hooks:", err);
      return false;
    }
  }

  /** Build the settings.json command string for the given runtime. */
  private buildCommand(runtime: HookRuntime): string {
    if (runtime === "powershell") {
      const ps1Path = HOOK_SCRIPT_PS1.replace(/\\/g, "/");
      // -NoProfile speeds up startup; -ExecutionPolicy Bypass avoids the
      // "running scripts is disabled" error on stricter user policies.
      return `powershell -NoProfile -ExecutionPolicy Bypass -File "${ps1Path}"`;
    }
    // Resolve node to its absolute path so the hook works in environments with
    // a restricted PATH (e.g. Claude Code Desktop co-work teammate processes
    // spawned by Electron that don't inherit the user's NVM/nvm4w PATH).
    const nodeBin = resolveNodePath();
    if (nodeBin === "node" && process.platform === "win32") {
      // node not found on PATH — auto-switch to PowerShell (always available
      // on Windows) so hooks work on systems where only Foxy.exe is shared.
      settingsManager.set("hookRuntime", "powershell");
      const ps1Path = HOOK_SCRIPT_PS1.replace(/\\/g, "/");
      return `powershell -NoProfile -ExecutionPolicy Bypass -File "${ps1Path}"`;
    }
    return `"${nodeBin}" "${HOOK_SCRIPT_MJS.replace(/\\/g, "/")}"`;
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
              !entry.hooks?.some(
                (h: any) =>
                  h.command?.includes("foxy-hook-sender") ||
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
      for (const script of [HOOK_SCRIPT_MJS, HOOK_SCRIPT_PS1, HOOK_SCRIPT_SH]) {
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
              h.command?.includes("foxy-hook-sender"),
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
      scriptExists:
        fs.existsSync(HOOK_SCRIPT_MJS) && fs.existsSync(HOOK_SCRIPT_SH),
      configExists: fs.existsSync(SETTINGS_FILE),
    };
  }

  private writeHookScript(port: number): void {
    // 1. Bash wrapper — thin shim that delegates to Node.js script.
    //    Running Claude Code sessions cache settings.json at startup,
    //    so they keep referencing "bash ~/.claude/foxy-hook-sender.sh".
    //    This wrapper ensures cached references still work after Foxy restarts.
    const bashWrapper = `#!/usr/bin/env bash
# Foxy Hook Sender — bash wrapper (delegates to Node.js)
# Auto-generated by Foxy. Do not edit manually.
exec node "$(dirname "$0")/foxy-hook-sender.mjs" "$@"
`;
    fs.writeFileSync(HOOK_SCRIPT_SH, bashWrapper, {
      encoding: "utf-8",
      mode: 0o755,
    });

    // 2. Node.js hook sender — works cross-platform (CLI + Desktop + Windows + Mac + Linux)
    const script = `#!/usr/bin/env node
// Foxy Hook Sender — sends Claude Code hook events to Foxy desktop app
// Auto-generated by Foxy. Do not edit manually.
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
        // Always write the response JSON to stdout so Claude Code can parse
        // the permissionDecision. Exit 2 is defense-in-depth for deny so
        // older Claude Code versions that rely on exit codes still block.
        process.stdout.write(data);
        if (data.includes('"deny"')) {
          process.exit(2);
        }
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
    fs.writeFileSync(HOOK_SCRIPT_MJS, script, {
      encoding: "utf-8",
      mode: 0o755,
    });

    // 3. PowerShell hook sender — zero-dependency fallback for Windows
    //    users without Node.js on PATH. Uses built-in Invoke-WebRequest.
    const ps1 = `# Foxy Hook Sender (PowerShell) — sends Claude Code hook events to Foxy.
# Auto-generated by Foxy. Do not edit manually.
$ErrorActionPreference = 'SilentlyContinue'
$body = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($body)) { exit 0 }

$port = ${port}
$url = "http://127.0.0.1:$port/hook"
$isBlocking = $body -match '"PermissionRequest"'
$timeoutSec = if ($isBlocking) { 120 } else { 5 }

try {
  $resp = Invoke-WebRequest -UseBasicParsing -Uri $url -Method Post \`
    -Body $body -ContentType 'application/json' -TimeoutSec $timeoutSec
  if ($isBlocking) {
    $text = $resp.Content
    if ($text -match '"deny"') {
      [Console]::Out.Write($text)
      exit 2
    }
    [Console]::Out.Write($text)
  }
} catch {
  # Foxy not running or HTTP error — fail silently so Claude keeps working.
}
exit 0
`;
    fs.writeFileSync(HOOK_SCRIPT_PS1, ps1, {
      encoding: "utf-8",
      mode: 0o755,
    });
  }

  /** Update the settings.json hook command to match a new runtime choice. */
  switchRuntime(runtime: HookRuntime, port: number): boolean {
    // Ensure all script files exist at the current port
    try {
      if (!fs.existsSync(CLAUDE_DIR)) {
        fs.mkdirSync(CLAUDE_DIR, { recursive: true });
      }
      this.writeHookScript(port);
    } catch (err) {
      console.error(
        "[ClaudeCodeProvider] switchRuntime: writeHookScript failed",
        err,
      );
      return false;
    }

    // Rewrite settings.json with the new command.
    try {
      if (!fs.existsSync(SETTINGS_FILE)) {
        // No settings yet — do a full install instead
        return this.install(port);
      }
      const settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
      if (!settings.hooks) settings.hooks = {};

      const newCommand = this.buildCommand(runtime);

      for (const eventType of Object.keys(settings.hooks)) {
        if (!Array.isArray(settings.hooks[eventType])) continue;
        for (const entry of settings.hooks[eventType]) {
          if (!Array.isArray(entry?.hooks)) continue;
          for (const h of entry.hooks) {
            if (h?.command?.includes("foxy-hook-sender")) {
              h.command = newCommand;
            }
          }
        }
      }

      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
      console.log(`[ClaudeCodeProvider] Switched hook runtime to ${runtime}`);
      return true;
    } catch (err) {
      console.error("[ClaudeCodeProvider] switchRuntime failed:", err);
      return false;
    }
  }
}

export const claudeCodeProvider = new ClaudeCodeProvider();
