import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { HookEventType, CliProvider } from "../../shared/types";
import { HookProvider, HookProviderStatus } from "./hook-provider";

const GEMINI_DIR = path.join(os.homedir(), ".gemini");
const SETTINGS_FILE = path.join(GEMINI_DIR, "settings.json");
const HOOK_SCRIPT = path.join(GEMINI_DIR, "notchy-hook-sender.mjs");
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

      const hookCommand = `node "${HOOK_SCRIPT.replace(/\\/g, "/")}"`;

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

      const legacySh = HOOK_SCRIPT.replace('.mjs', '.sh');
      if (fs.existsSync(legacySh)) {
        try { fs.unlinkSync(legacySh); } catch { /* ignore */ }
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
    const script = `#!/usr/bin/env node
// Notchy Hook Sender — sends Gemini CLI hook events to Notchy desktop app
// Auto-generated by Notchy. Do not edit manually.
import { request } from "node:http";

const PORT = ${port};
const URL = \`http://127.0.0.1:\${PORT}/hook\`;

let body = "";
process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk) => (body += chunk));
process.stdin.on("end", () => {
  if (!body.trim()) process.exit(0);

  let parsed;
  try { parsed = JSON.parse(body); } catch { process.exit(0); }

  // Map Gemini event names to Notchy internal names
  const rawEvent = parsed.hook_event_name || "";
  const eventMap = {
    BeforeModel: "UserPromptSubmit",
    AfterModel: "AssistantResponse",
    BeforeTool: "PreToolUse",
    AfterTool: "PostToolUse",
    PreCompress: "PreCompact",
    BeforeAgent: "SubagentStart",
    AfterAgent: "SubagentStop",
  };
  const mappedEvent = eventMap[rawEvent] || rawEvent;

  // Inject cli_provider and mapped event name
  parsed.cli_provider = "gemini";
  parsed.hook_event_name = mappedEvent;
  parsed.session_id = parsed.session_id || process.env.GEMINI_SESSION_ID || "";
  parsed.timestamp = parsed.timestamp || Date.now();

  const payload = JSON.stringify(parsed);
  const isBlocking = rawEvent === "BeforeTool";
  const timeout = isBlocking ? 120000 : 5000;

  const urlObj = new globalThis.URL(URL);
  const req = request({
    hostname: urlObj.hostname,
    port: urlObj.port,
    path: urlObj.pathname,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    timeout,
  }, (res) => {
    if (!isBlocking) process.exit(0);
    let data = "";
    res.on("data", (chunk) => (data += chunk));
    res.on("end", () => {
      if (data.includes('"deny"')) process.exit(2);
      process.stdout.write(data);
      process.exit(0);
    });
  });

  req.on("error", () => process.exit(0));
  req.on("timeout", () => { req.destroy(); process.exit(0); });
  req.write(payload);
  req.end();

  if (!isBlocking) {
    setTimeout(() => process.exit(0), 200);
  }
});
`;
    fs.writeFileSync(HOOK_SCRIPT, script, { encoding: "utf-8", mode: 0o755 });
  }
}

export const geminiCliProvider = new GeminiCliProvider();
