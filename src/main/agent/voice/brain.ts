import { spawn } from "child_process";

// Built-in tools the voice brain must never use (it's a conversational + MCP
// assistant, not a coding agent). Always blocked, on every turn.
const BUILTIN_BLOCK = ["Bash", "Write", "Edit", "NotebookEdit", "KillShell"];

export interface VoiceArgsOpts {
  disallowedTools?: string[];
  mcpConfigPath: string;
  system: string;
  sessionId?: string;
  model?: string;
  maxTurns?: number;
}

/** Build the argv for one conversational voice turn. Pure. */
export function buildVoiceArgs(o: VoiceArgsOpts): string[] {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    "bypassPermissions",
  ];
  if (o.model) args.push("--model", o.model);
  if (o.maxTurns) args.push("--max-turns", String(o.maxTurns));
  // No --tools allowlist: all MCP read tools (foxy, Slack, Notion, ADO) stay
  // available. We instead DENY: dangerous built-ins always, plus write MCP
  // tools on normal turns (omitted on a confirmed-write turn).
  const disallowed = [...BUILTIN_BLOCK, ...(o.disallowedTools ?? [])];
  args.push("--disallowed-tools", disallowed.join(","));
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
  cwd: string; // STABLE per launch — --resume is dir-scoped
  timeoutMs?: number; // default 60_000
  model?: string;
  /** Write/destructive MCP tools blocked on normal turns; allowed only on a
   *  confirmed-write turn (allowWrites=true). */
  writeTools: string[];
  mcpConfigPath: string;
  system: string;
  maxTurns?: number;
}

/** One conversational turn on the subscription CLI, with session continuity. */
export class VoiceBrain {
  private child: ReturnType<typeof spawn> | null = null;

  constructor(private readonly opts: VoiceBrainOpts) {}

  /** Kill the in-flight turn (barge-in). The pending ask() rejects. */
  abort(): void {
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
  }

  ask(
    prompt: string,
    sessionId?: string,
    model?: string,
    allowWrites = false,
  ): Promise<VoiceReply> {
    const command = this.opts.command ?? "claude";
    const args = buildVoiceArgs({
      // Writes blocked on normal turns; allowed only after spoken confirmation.
      disallowedTools: allowWrites ? undefined : this.opts.writeTools,
      mcpConfigPath: this.opts.mcpConfigPath,
      system: this.opts.system,
      model: model ?? this.opts.model, // per-turn tier (haiku/sonnet) overrides default
      maxTurns: this.opts.maxTurns,
      sessionId,
    });
    return new Promise<VoiceReply>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: this.opts.cwd,
        shell: process.platform === "win32",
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
      child.stdin.write(prompt);
      child.stdin.end();
    });
  }
}
