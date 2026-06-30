import { spawn } from "child_process";

export interface VoiceArgsOpts {
  tools: string[];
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
  if (o.tools.length) args.push("--tools", o.tools.join(","));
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
  tools: string[];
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

  ask(prompt: string, sessionId?: string, model?: string): Promise<VoiceReply> {
    const command = this.opts.command ?? "claude";
    const args = buildVoiceArgs({
      tools: this.opts.tools,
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
