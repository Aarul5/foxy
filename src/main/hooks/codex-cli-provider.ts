import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { HookEventType, CliProvider } from "../../shared/types";
import { HookProvider, HookProviderStatus } from "./hook-provider";

const CODEX_DIR = path.join(os.homedir(), ".codex");
const CONFIG_FILE = path.join(CODEX_DIR, "hooks.json");
const HOOK_SCRIPT = path.join(CODEX_DIR, "foxy-hook-sender.mjs");
const BACKUP_SUFFIX = ".foxy-backup";

// Codex CLI hook events (PascalCase, same format as Claude Code)
const HOOK_EVENTS: string[] = [
  "SessionStart",
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
];

// PreToolUse blocks to allow permission deny
const BLOCKING_EVENTS = new Set(["PreToolUse"]);

class CodexCliProvider implements HookProvider {
  readonly providerId = CliProvider.Codex;
  readonly displayName = "OpenAI Codex CLI";

  install(port: number): boolean {
    try {
      if (!fs.existsSync(CODEX_DIR)) {
        fs.mkdirSync(CODEX_DIR, { recursive: true });
      }

      this.writeHookScript(port);

      // Read existing config or create new
      let config: any = {};
      if (fs.existsSync(CONFIG_FILE)) {
        const existing = fs.readFileSync(CONFIG_FILE, "utf-8");
        fs.writeFileSync(CONFIG_FILE + BACKUP_SUFFIX, existing);
        try {
          config = JSON.parse(existing);
        } catch {
          config = {};
        }
      }

      if (!config.hooks) {
        config.hooks = {};
      }

      const hookCommand = `node "${HOOK_SCRIPT.replace(/\\/g, "/")}"`;

      for (const eventType of HOOK_EVENTS) {
        if (!config.hooks[eventType]) {
          config.hooks[eventType] = [];
        }

        const hookArray = config.hooks[eventType] as any[];
        const hasNotchy = hookArray.some((entry: any) =>
          entry.hooks?.some((h: any) =>
            h.command?.includes("foxy-hook-sender"),
          ),
        );

        if (!hasNotchy) {
          const timeout = BLOCKING_EVENTS.has(eventType) ? 600 : 10;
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

      fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
      console.log("[CodexCliProvider] Hooks installed (port " + port + ")");
      return true;
    } catch (err) {
      console.error("[CodexCliProvider] Failed to install hooks:", err);
      return false;
    }
  }

  uninstall(): boolean {
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
        if (config.hooks) {
          for (const eventType of Object.keys(config.hooks)) {
            if (Array.isArray(config.hooks[eventType])) {
              config.hooks[eventType] = config.hooks[eventType].filter(
                (entry: any) =>
                  !entry.hooks?.some((h: any) =>
                    h.command?.includes("foxy-hook-sender"),
                  ),
              );
              if (config.hooks[eventType].length === 0) {
                delete config.hooks[eventType];
              }
            }
          }

          if (Object.keys(config.hooks).length === 0) {
            delete config.hooks;
          }

          fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
        }
      }

      if (fs.existsSync(HOOK_SCRIPT)) {
        try {
          fs.unlinkSync(HOOK_SCRIPT);
        } catch {
          /* ignore */
        }
      }

      const legacySh = HOOK_SCRIPT.replace(".mjs", ".sh");
      if (fs.existsSync(legacySh)) {
        try {
          fs.unlinkSync(legacySh);
        } catch {
          /* ignore */
        }
      }

      console.log("[CodexCliProvider] Hooks uninstalled");
      return true;
    } catch (err) {
      console.error("[CodexCliProvider] Failed to uninstall hooks:", err);
      return false;
    }
  }

  updatePort(port: number): void {
    this.writeHookScript(port);
    console.log("[CodexCliProvider] Hook script updated to port " + port);
  }

  isInstalled(): boolean {
    try {
      if (!fs.existsSync(CONFIG_FILE)) return false;
      const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
      if (!config.hooks) return false;

      return Object.values(config.hooks).some(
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
      scriptExists: fs.existsSync(HOOK_SCRIPT),
      configExists: fs.existsSync(CONFIG_FILE),
    };
  }

  private writeHookScript(port: number): void {
    const script = `#!/usr/bin/env node
// Foxy Hook Sender — sends Codex CLI hook events to Foxy desktop app
// Auto-generated by Foxy. Do not edit manually.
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

  // Inject cli_provider
  parsed.cli_provider = "codex";
  parsed.timestamp = parsed.timestamp || Date.now();

  const payload = JSON.stringify(parsed);
  const isBlocking = (parsed.hook_event_name || "").includes("PreToolUse");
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

export const codexCliProvider = new CodexCliProvider();
