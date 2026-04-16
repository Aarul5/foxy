import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { HookEventType, CliProvider } from "../../shared/types";
import { HookProvider, HookProviderStatus } from "./hook-provider";

const GEMINI_DIR = path.join(os.homedir(), ".gemini");
const SETTINGS_FILE = path.join(GEMINI_DIR, "settings.json");
const HOOK_SCRIPT = path.join(GEMINI_DIR, "notchy-hook-sender.sh");
const BACKUP_SUFFIX = ".notchy-backup";

// Gemini CLI hook events — note timeouts are in milliseconds
const HOOK_EVENTS: string[] = [
  "SessionStart",
  "SessionEnd",
  "BeforeAgent",
  "AfterAgent",
  "BeforeModel",
  "AfterModel",
  "BeforeTool",
  "AfterTool",
  "PreCompress",
  "Notification",
];

// BeforeTool blocks to allow permission deny
const BLOCKING_EVENTS = new Set(["BeforeTool"]);
const BLOCKING_TIMEOUT_MS = 120000;
const DEFAULT_TIMEOUT_MS = 60000;

class GeminiCliProvider implements HookProvider {
  readonly providerId = CliProvider.Gemini;
  readonly displayName = "Google Gemini CLI";

  install(port: number): boolean {
    try {
      if (!fs.existsSync(GEMINI_DIR)) {
        fs.mkdirSync(GEMINI_DIR, { recursive: true });
      }

      this.writeHookScript(port);

      // Read existing settings — preserve non-hook keys (extensions, etc.)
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

      const hookCommand = "bash ~/.gemini/notchy-hook-sender.sh";

      for (const eventType of HOOK_EVENTS) {
        if (!settings.hooks[eventType]) {
          settings.hooks[eventType] = [];
        }

        const hookArray = settings.hooks[eventType] as any[];

        // Detect existing notchy hook by the name field
        const hasNotchy = hookArray.some(
          (entry: any) =>
            entry.hooks?.some((h: any) => h.name === "notchy") ?? false,
        );

        if (!hasNotchy) {
          const timeout = BLOCKING_EVENTS.has(eventType)
            ? BLOCKING_TIMEOUT_MS
            : DEFAULT_TIMEOUT_MS;
          hookArray.push({
            matcher: "",
            hooks: [
              {
                name: "notchy",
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
        "[GeminiCliProvider] Hooks installed (port " + port + ")",
      );
      return true;
    } catch (err) {
      console.error("[GeminiCliProvider] Failed to install hooks:", err);
      return false;
    }
  }

  uninstall(): boolean {
    try {
      if (fs.existsSync(SETTINGS_FILE)) {
        const settings = JSON.parse(
          fs.readFileSync(SETTINGS_FILE, "utf-8"),
        );
        if (settings.hooks) {
          for (const eventType of Object.keys(settings.hooks)) {
            if (Array.isArray(settings.hooks[eventType])) {
              settings.hooks[eventType] = settings.hooks[eventType].filter(
                (entry: any) =>
                  !entry.hooks?.some((h: any) => h.name === "notchy"),
              );
              if (settings.hooks[eventType].length === 0) {
                delete settings.hooks[eventType];
              }
            }
          }

          if (Object.keys(settings.hooks).length === 0) {
            delete settings.hooks;
          }

          // Write back — preserves other top-level keys
          fs.writeFileSync(
            SETTINGS_FILE,
            JSON.stringify(settings, null, 2),
          );
        }
      }

      if (fs.existsSync(HOOK_SCRIPT)) {
        try {
          fs.unlinkSync(HOOK_SCRIPT);
        } catch {
          /* ignore */
        }
      }

      console.log("[GeminiCliProvider] Hooks uninstalled");
      return true;
    } catch (err) {
      console.error("[GeminiCliProvider] Failed to uninstall hooks:", err);
      return false;
    }
  }

  updatePort(port: number): void {
    this.writeHookScript(port);
    console.log("[GeminiCliProvider] Hook script updated to port " + port);
  }

  isInstalled(): boolean {
    try {
      if (!fs.existsSync(SETTINGS_FILE)) return false;
      const settings = JSON.parse(
        fs.readFileSync(SETTINGS_FILE, "utf-8"),
      );
      if (!settings.hooks) return false;

      return Object.values(settings.hooks).some(
        (entries: any) =>
          Array.isArray(entries) &&
          entries.some((entry: any) =>
            entry.hooks?.some((h: any) => h.name === "notchy"),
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
# Notchy Hook Sender — sends Gemini CLI hook events to Notchy desktop app
# Auto-generated by Notchy. Do not edit manually.

PORT=${port}
URL="http://127.0.0.1:\${PORT}/hook"

# Read event JSON from stdin
BODY=$(cat)

if [ -z "$BODY" ]; then
  exit 0
fi

# Map Gemini event names to Notchy internal names
RAW_EVENT=$(echo "$BODY" | grep -o '"hook_event_name":"[^"]*"' | head -1 | cut -d'"' -f4)
case "$RAW_EVENT" in
  BeforeModel)   MAPPED_EVENT="UserPromptSubmit" ;;
  AfterModel)    MAPPED_EVENT="AssistantResponse" ;;
  BeforeTool)    MAPPED_EVENT="PreToolUse" ;;
  AfterTool)     MAPPED_EVENT="PostToolUse" ;;
  PreCompress)   MAPPED_EVENT="PreCompact" ;;
  BeforeAgent)   MAPPED_EVENT="SubagentStart" ;;
  AfterAgent)    MAPPED_EVENT="SubagentStop" ;;
  *)             MAPPED_EVENT="$RAW_EVENT" ;;
esac

# Inject cli_provider, mapped hook_event_name, and session_id from env
EXTRA='"cli_provider":"geminiCli","hook_event_name":"'"$MAPPED_EVENT"'"'
if [ -n "$GEMINI_SESSION_ID" ]; then
  EXTRA="\${EXTRA},\\"session_id\\":\\"$GEMINI_SESSION_ID\\""
fi
BODY=$(echo "$BODY" | sed "s/^{/{$EXTRA,/")

# Check if this is a BeforeTool event (blocking)
if [ "$RAW_EVENT" = "BeforeTool" ]; then
  # Blocking: wait for permission decision (up to 120 seconds)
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

export const geminiCliProvider = new GeminiCliProvider();
