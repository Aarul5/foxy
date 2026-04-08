import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { HookEventType } from "../shared/types";

const CLAUDE_DIR = path.join(os.homedir(), ".claude");
const SETTINGS_FILE = path.join(CLAUDE_DIR, "settings.json");
const HOOK_SCRIPT = path.join(CLAUDE_DIR, "notchy-hook-sender.ps1");
const BACKUP_SUFFIX = ".notchy-backup";

// All hook event types that Claude Code supports
const HOOK_EVENTS: string[] = [
  HookEventType.PreToolUse,
  HookEventType.PostToolUse,
  HookEventType.PostToolUseFailure,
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
];

class HookInstaller {
  install(port: number): boolean {
    try {
      // Ensure .claude directory exists
      if (!fs.existsSync(CLAUDE_DIR)) {
        fs.mkdirSync(CLAUDE_DIR, { recursive: true });
      }

      // Write the PowerShell hook sender script
      this.writeHookScript(port);

      // Read existing settings or create new
      let settings: any = {};
      if (fs.existsSync(SETTINGS_FILE)) {
        // Backup existing settings
        const existing = fs.readFileSync(SETTINGS_FILE, "utf-8");
        fs.writeFileSync(SETTINGS_FILE + BACKUP_SUFFIX, existing);
        try {
          settings = JSON.parse(existing);
        } catch {
          settings = {};
        }
      }

      // Ensure hooks object exists
      if (!settings.hooks) {
        settings.hooks = {};
      }

      // Add notchy hook entries for each event type
      for (const eventType of HOOK_EVENTS) {
        if (!settings.hooks[eventType]) {
          settings.hooks[eventType] = [];
        }

        // Check if notchy hook already exists
        const hookArray = settings.hooks[eventType] as any[];
        const hasNotchy = hookArray.some((entry: any) =>
          entry.hooks?.some((h: any) =>
            h.command?.includes("notchy-hook-sender"),
          ),
        );

        if (!hasNotchy) {
          hookArray.push({
            matcher: "",
            hooks: [
              {
                type: "command",
                command: `powershell -ExecutionPolicy Bypass -File "${HOOK_SCRIPT.replace(/\\/g, "/")}"`,
              },
            ],
          });
        }
      }

      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
      console.log("[HookInstaller] Hooks installed successfully");
      return true;
    } catch (err) {
      console.error("[HookInstaller] Failed to install hooks:", err);
      return false;
    }
  }

  uninstall(): boolean {
    try {
      if (!fs.existsSync(SETTINGS_FILE)) return true;

      const settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
      if (!settings.hooks) return true;

      // Remove notchy hook entries from all event types
      for (const eventType of Object.keys(settings.hooks)) {
        if (Array.isArray(settings.hooks[eventType])) {
          settings.hooks[eventType] = settings.hooks[eventType].filter(
            (entry: any) =>
              !entry.hooks?.some((h: any) =>
                h.command?.includes("notchy-hook-sender"),
              ),
          );
          // Clean up empty arrays
          if (settings.hooks[eventType].length === 0) {
            delete settings.hooks[eventType];
          }
        }
      }

      // Clean up empty hooks object
      if (Object.keys(settings.hooks).length === 0) {
        delete settings.hooks;
      }

      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));

      // Remove hook script
      if (fs.existsSync(HOOK_SCRIPT)) {
        fs.unlinkSync(HOOK_SCRIPT);
      }

      console.log("[HookInstaller] Hooks uninstalled successfully");
      return true;
    } catch (err) {
      console.error("[HookInstaller] Failed to uninstall hooks:", err);
      return false;
    }
  }

  isInstalled(): boolean {
    try {
      if (!fs.existsSync(SETTINGS_FILE)) return false;
      const settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
      if (!settings.hooks) return false;

      // Check if at least one notchy hook exists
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

  reinstall(newPort: number): boolean {
    this.uninstall();
    return this.install(newPort);
  }

  getStatus(): {
    installed: boolean;
    scriptExists: boolean;
    settingsExists: boolean;
  } {
    return {
      installed: this.isInstalled(),
      scriptExists: fs.existsSync(HOOK_SCRIPT),
      settingsExists: fs.existsSync(SETTINGS_FILE),
    };
  }

  private writeHookScript(port: number): void {
    const lines = [
      "# Notchy Hook Sender - sends Claude Code hook events to Notchy desktop app",
      "# Auto-generated by Notchy. Do not edit manually.",
      "param()",
      "",
      '$ErrorActionPreference = "SilentlyContinue"',
      "",
      "$port = " + port,
      '$url = "http://127.0.0.1:$port/hook"',
      "",
      "# Read event JSON from stdin",
      "$inputLines = @()",
      "while ($line = [Console]::In.ReadLine()) {",
      "    if ($null -eq $line) { break }",
      "    $inputLines += $line",
      "}",
      "$body = $inputLines -join [System.Environment]::NewLine",
      "",
      "if (-not $body -or $body.Trim().Length -eq 0) {",
      "    exit 0",
      "}",
      "",
      "# Inject process info",
      "try {",
      "    $jsonObj = $body | ConvertFrom-Json",
      '    $jsonObj | Add-Member -NotePropertyName "terminal_pid" -NotePropertyValue $PID -Force',
      '    $parentPid = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction SilentlyContinue).ParentProcessId',
      "    if ($parentPid) {",
      '        $jsonObj | Add-Member -NotePropertyName "shell_pid" -NotePropertyValue $parentPid -Force',
      "    }",
      "    $body = $jsonObj | ConvertTo-Json -Depth 20 -Compress",
      "} catch {",
      "    # If JSON manipulation fails, send original body",
      "}",
      "",
      "# Check if this is a PermissionRequest (blocking)",
      '$isPermission = $body -match \'"hook_event_name"\\s*:\\s*"PermissionRequest"\'',
      "",
      "try {",
      "    if ($isPermission) {",
      "        # Blocking: wait for response (up to 120 seconds)",
      '        $response = Invoke-RestMethod -Uri $url -Method Post -Body $body -ContentType "application/json" -TimeoutSec 120',
      "        # Check decision",
      '        if ($response.hookSpecificOutput.decision.behavior -eq "deny") {',
      "            exit 2",
      "        }",
      "        # Output the response JSON for Claude Code to read",
      "        $response | ConvertTo-Json -Depth 10 -Compress",
      "        exit 0",
      "    } else {",
      "        # Fire and forget",
      '        Invoke-RestMethod -Uri $url -Method Post -Body $body -ContentType "application/json" -TimeoutSec 5 | Out-Null',
      "        exit 0",
      "    }",
      "} catch {",
      "    # Connection failed - fail open",
      "    exit 0",
      "}",
    ];
    fs.writeFileSync(HOOK_SCRIPT, lines.join("\r\n"), "utf-8");
  }
}

export const hookInstaller = new HookInstaller();
