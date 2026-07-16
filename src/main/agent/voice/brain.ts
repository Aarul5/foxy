import { spawn } from "child_process";
import { StreamJsonParser } from "./stream-parser";
import { buildAuthorizedExecutionPrompt } from "./tools/compatibility-proposal";
import type { AuthorizedVoiceToolInvocation } from "./tools/types";

// Built-in tools the voice brain must never use (it's a conversational + MCP
// assistant, not a coding agent). Always blocked, on every turn.
const BUILTIN_BLOCK = ["Bash", "Write", "Edit", "NotebookEdit", "KillShell"];

export interface VoiceArgsOpts {
  disallowedTools?: string[];
  allowedTools?: string[];
  mcpConfigPath: string;
  system: string;
  sessionId?: string;
  model?: string;
  maxTurns?: number;
  /** stream-json with partial messages (requires --verbose per CLI). */
  stream?: boolean;
  /** Settings FILE to load (disableAllHooks). A path, never inline JSON —
   *  cmd.exe under shell:true eats the quotes out of JSON argv. */
  settingsPath?: string;
}

/** Build the argv for one conversational voice turn. Pure. */
export function buildVoiceArgs(o: VoiceArgsOpts): string[] {
  const args = ["-p"];
  if (o.stream) {
    args.push(
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose", // the CLI refuses -p + stream-json without it
    );
  } else {
    args.push("--output-format", "json");
  }
  args.push("--permission-mode", "bypassPermissions");
  // Foxy supplies an app-owned settings file. It replaces untrusted workflow
  // hooks with the exact-argument authorization hook while user MCP connector
  // configuration remains available.
  if (o.settingsPath) args.push("--settings", o.settingsPath);
  if (o.model) args.push("--model", o.model);
  if (o.maxTurns) args.push("--max-turns", String(o.maxTurns));
  // Dangerous built-ins are always denied. Callers also pass an explicit
  // read-tool allowlist on normal turns, or one exact write on an authorized
  // turn, so newly appearing/unknown MCP tools fail closed.
  const disallowed = [...BUILTIN_BLOCK, ...(o.disallowedTools ?? [])];
  args.push("--disallowed-tools", disallowed.join(","));
  if (o.allowedTools) args.push("--tools", o.allowedTools.join(","));
  args.push("--mcp-config", o.mcpConfigPath);
  if (o.sessionId) args.push("--resume", o.sessionId);
  args.push("--append-system-prompt", o.system);
  return args;
}

export interface VoiceReply {
  text: string;
  sessionId?: string;
  costUsd?: number;
}
export interface VoiceBrainOpts {
  command?: string; // default "claude"
  /** Spawn through a shell? ONLY for legacy .cmd shims — cmd.exe mangles argv
   *  (splits spaced args, truncates at newlines). claude.exe → false. */
  shell?: boolean;
  cwd: string; // STABLE per launch — --resume is dir-scoped
  timeoutMs?: number; // default 60_000
  model?: string;
  /** Write/destructive MCP tools blocked on normal turns. An authorized turn
   * exposes exactly one tool and a PreToolUse hook enforces exact arguments. */
  writeTools: string[];
  /** Known read-only Foxy/connector tools allowed on normal turns. */
  readTools: string[];
  mcpConfigPath: string;
  /** Static prompt, or a per-turn resolver (e.g. base + editable rules file
   *  read fresh each turn so owner edits apply on the next question). */
  system: string | (() => string);
  maxTurns?: number;
  /** Settings file passed to every turn (hook isolation + authorization). */
  settingsPath?: string;
}

/** One conversational turn on the subscription CLI, with session continuity. */
export class VoiceBrain {
  private child: ReturnType<typeof spawn> | null = null;
  // The child a barge-in killed: its turn must REJECT even if output arrives
  // before the process tree fully dies (never speak a cancelled reply).
  private abortedChild: ReturnType<typeof spawn> | null = null;

  constructor(private readonly opts: VoiceBrainOpts) {}

  private resolveSystem(): string {
    return typeof this.opts.system === "function"
      ? this.opts.system()
      : this.opts.system;
  }

  /** A turn is currently in flight (used to suppress greetings mid-turn). */
  busy(): boolean {
    return this.child != null;
  }

  /** Kill the in-flight turn (barge-in). The pending ask()/askStream rejects. */
  abort(): void {
    const child = this.child;
    if (!child) return;
    this.abortedChild = child;
    if (process.platform === "win32" && child.pid) {
      // shell:true wraps the CLI in cmd.exe — a plain kill() only takes down
      // the wrapper and the claude grandchild keeps streaming. Kill the tree.
      try {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          windowsHide: true,
        });
      } catch {
        child.kill();
      }
    } else {
      child.kill();
    }
    this.child = null;
  }

  /** True (once) if this child was ended by abort(); clears the flag. */
  private consumeAborted(child: ReturnType<typeof spawn>): boolean {
    if (this.abortedChild !== child) return false;
    this.abortedChild = null;
    return true;
  }

  ask(
    prompt: string,
    sessionId?: string,
    model?: string,
    authorization?: AuthorizedVoiceToolInvocation,
  ): Promise<VoiceReply> {
    const command = this.opts.command ?? "claude";
    const args = buildVoiceArgs({
      disallowedTools: authorization
        ? this.opts.writeTools.filter((name) => name !== authorization.toolName)
        : this.opts.writeTools,
      allowedTools: authorization
        ? [authorization.toolName]
        : this.opts.readTools,
      mcpConfigPath: this.opts.mcpConfigPath,
      system: this.resolveSystem(),
      model: model ?? this.opts.model, // per-turn tier (haiku/sonnet) overrides default
      maxTurns: this.opts.maxTurns,
      sessionId,
      settingsPath: this.opts.settingsPath,
    });
    return new Promise<VoiceReply>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: this.opts.cwd,
        shell: this.opts.shell ?? process.platform === "win32",
        windowsHide: true,
      });
      this.child = child;
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("voice claude timed out"));
      }, this.opts.timeoutMs ?? 60_000);
      child.stdout.on("data", (d) => (stdout += d.toString()));
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("error", (err) => {
        clearTimeout(timer);
        this.child = null;
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        this.child = null;
        if (this.consumeAborted(child)) {
          reject(new Error("voice turn aborted"));
          return;
        }
        if (code !== 0) {
          reject(
            new Error(
              `voice claude exited ${code}: ${stderr.trim() || stdout.trim()}`,
            ),
          );
          return;
        }
        try {
          const env = JSON.parse(stdout) as {
            result?: string;
            session_id?: string;
            total_cost_usd?: number;
          };
          resolve({
            text: env.result ?? stdout,
            sessionId: env.session_id,
            costUsd: env.total_cost_usd,
          });
        } catch {
          resolve({ text: stdout });
        }
      });
      child.stdin.write(
        authorization
          ? buildAuthorizedExecutionPrompt(
              authorization.toolName,
              authorization.toolVersion,
              authorization.arguments,
            )
          : prompt,
      );
      child.stdin.end();
    });
  }

  /** One streaming turn: onDelta fires per speakable text delta while the
   *  reply is being produced; resolves with the same envelope shape as ask().
   *  MAX_THINKING_TOKENS=0 trims silent thinking before the first word. */
  askStream(
    prompt: string,
    sessionId: string | undefined,
    model: string | undefined,
    authorization: AuthorizedVoiceToolInvocation | undefined,
    onDelta: (text: string, msgIndex: number) => void,
  ): Promise<VoiceReply> {
    const command = this.opts.command ?? "claude";
    const args = buildVoiceArgs({
      disallowedTools: authorization
        ? this.opts.writeTools.filter((name) => name !== authorization.toolName)
        : this.opts.writeTools,
      allowedTools: authorization
        ? [authorization.toolName]
        : this.opts.readTools,
      mcpConfigPath: this.opts.mcpConfigPath,
      system: this.resolveSystem(),
      model: model ?? this.opts.model,
      maxTurns: this.opts.maxTurns,
      sessionId,
      stream: true,
      settingsPath: this.opts.settingsPath,
    });
    return new Promise<VoiceReply>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: this.opts.cwd,
        shell: this.opts.shell ?? process.platform === "win32",
        windowsHide: true,
        env: { ...process.env, MAX_THINKING_TOKENS: "0" },
      });
      this.child = child;
      const parser = new StreamJsonParser(onDelta);
      let stderr = "";
      // Streaming turns include tool round-trips — allow longer than batch.
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("voice claude (stream) timed out"));
      }, this.opts.timeoutMs ?? 120_000);
      child.stdout.on("data", (d) => parser.feed(d.toString()));
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("error", (err) => {
        clearTimeout(timer);
        this.child = null;
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        this.child = null;
        if (this.consumeAborted(child)) {
          reject(new Error("voice turn aborted"));
          return;
        }
        const env = parser.end();
        if (env) {
          resolve({
            text: env.text,
            sessionId: env.sessionId,
            costUsd: env.costUsd,
          });
        } else {
          reject(
            new Error(
              `voice claude (stream) exited ${code} with no result envelope: ${stderr.trim().slice(0, 300)}`,
            ),
          );
        }
      });
      child.stdin.write(
        authorization
          ? buildAuthorizedExecutionPrompt(
              authorization.toolName,
              authorization.toolVersion,
              authorization.arguments,
            )
          : prompt,
      );
      child.stdin.end();
    });
  }
}
