import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { StreamJsonParser, type StreamEnvelope } from "./stream-parser";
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
  /** Keep stdin open and accept JSONL user messages for process reuse. */
  inputStream?: boolean;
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
  if (o.inputStream) {
    if (!o.stream) throw new Error("stream-json input requires stream output");
    args.push("--input-format", "stream-json");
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
  /** Reuse one normal read-only Haiku stream process between voice turns. */
  persistentStreaming?: boolean;
  persistentIdleMs?: number;
  /** Test/runtime wrapper arguments inserted before Claude CLI arguments. */
  commandArgsPrefix?: string[];
  onPersistentLaneEvent?: (
    event: "started" | "reused" | "turn-completed" | "stopped" | "failed",
  ) => void;
}

interface PersistentTurn {
  parser: StreamJsonParser;
  resolve: (reply: VoiceReply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PersistentLane {
  child: ChildProcessWithoutNullStreams;
  signature: string;
  requestedSessionId?: string;
  sessionId?: string;
  pending: PersistentTurn | null;
  stderr: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/** One conversational turn on the subscription CLI, with session continuity. */
export class VoiceBrain {
  private child: ChildProcessWithoutNullStreams | null = null;
  // The child a barge-in killed: its turn must REJECT even if output arrives
  // before the process tree fully dies (never speak a cancelled reply).
  private abortedChild: ChildProcessWithoutNullStreams | null = null;
  private persistentLane: PersistentLane | null = null;

  constructor(private readonly opts: VoiceBrainOpts) {}

  private resolveSystem(): string {
    return typeof this.opts.system === "function"
      ? this.opts.system()
      : this.opts.system;
  }

  /** A turn is currently in flight (used to suppress greetings mid-turn). */
  busy(): boolean {
    return this.child != null || this.persistentLane?.pending != null;
  }

  /** Kill the in-flight turn (barge-in). The pending ask()/askStream rejects. */
  abort(): void {
    const child = this.child;
    if (child) {
      this.abortedChild = child;
      this.killProcess(child);
      this.child = null;
    }
    if (this.persistentLane?.pending)
      this.stopPersistentLane(new Error("voice turn aborted"));
  }

  dispose(): void {
    const child = this.child;
    if (child) this.killProcess(child);
    this.child = null;
    this.stopPersistentLane(new Error("voice brain disposed"));
  }

  /** True (once) if this child was ended by abort(); clears the flag. */
  private consumeAborted(child: ChildProcessWithoutNullStreams): boolean {
    if (this.abortedChild !== child) return false;
    this.abortedChild = null;
    return true;
  }

  private spawnClaude(
    args: string[],
    trimThinking = false,
  ): ChildProcessWithoutNullStreams {
    const command = this.opts.command ?? "claude";
    return spawn(command, [...(this.opts.commandArgsPrefix ?? []), ...args], {
      cwd: this.opts.cwd,
      shell: this.opts.shell ?? process.platform === "win32",
      windowsHide: true,
      env: trimThinking
        ? { ...process.env, MAX_THINKING_TOKENS: "0" }
        : process.env,
    }) as ChildProcessWithoutNullStreams;
  }

  private killProcess(child: ChildProcessWithoutNullStreams): void {
    if (process.platform === "win32" && child.pid) {
      try {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          windowsHide: true,
        });
        return;
      } catch {
        // Fall through to the direct child kill.
      }
    }
    child.kill();
  }

  ask(
    prompt: string,
    sessionId?: string,
    model?: string,
    authorization?: AuthorizedVoiceToolInvocation,
  ): Promise<VoiceReply> {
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
      const child = this.spawnClaude(args);
      this.child = child;
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        this.killProcess(child);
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
    if (
      this.opts.persistentStreaming === true &&
      !authorization &&
      (model ?? this.opts.model) === "haiku"
    ) {
      return this.askPersistentStream(prompt, sessionId, onDelta);
    }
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
      const child = this.spawnClaude(args, true);
      this.child = child;
      const parser = new StreamJsonParser(onDelta);
      let stderr = "";
      // Streaming turns include tool round-trips — allow longer than batch.
      const timer = setTimeout(() => {
        this.killProcess(child);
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

  private askPersistentStream(
    prompt: string,
    sessionId: string | undefined,
    onDelta: (text: string, msgIndex: number) => void,
  ): Promise<VoiceReply> {
    const system = this.resolveSystem();
    const signature = JSON.stringify({
      model: "haiku",
      system,
      writeTools: this.opts.writeTools,
      readTools: this.opts.readTools,
      mcpConfigPath: this.opts.mcpConfigPath,
      settingsPath: this.opts.settingsPath,
      maxTurns: this.opts.maxTurns,
    });
    let lane = this.persistentLane;
    const laneSessionId = lane?.sessionId ?? lane?.requestedSessionId;
    if (
      lane &&
      (lane.signature !== signature || laneSessionId !== sessionId)
    ) {
      this.stopPersistentLane(new Error("voice lane configuration changed"));
      lane = null;
    }
    if (!lane) {
      const args = buildVoiceArgs({
        disallowedTools: this.opts.writeTools,
        allowedTools: this.opts.readTools,
        mcpConfigPath: this.opts.mcpConfigPath,
        system,
        model: "haiku",
        maxTurns: this.opts.maxTurns,
        sessionId,
        stream: true,
        inputStream: true,
        settingsPath: this.opts.settingsPath,
      });
      const child = this.spawnClaude(args, true);
      const createdLane: PersistentLane = {
        child,
        signature,
        requestedSessionId: sessionId,
        sessionId,
        pending: null,
        stderr: "",
        idleTimer: null,
      };
      lane = createdLane;
      this.persistentLane = createdLane;
      this.opts.onPersistentLaneEvent?.("started");
      child.stdout.on("data", (chunk) => {
        if (this.persistentLane !== createdLane) return;
        createdLane.pending?.parser.feed(chunk.toString());
      });
      child.stderr.on("data", (chunk) => {
        if (this.persistentLane !== createdLane) return;
        createdLane.stderr = (createdLane.stderr + chunk.toString()).slice(-2_000);
      });
      child.stdin.on("error", (error) =>
        this.failPersistentLane(createdLane, new Error("voice lane pipe failed", { cause: error })),
      );
      child.on("error", (error) => this.failPersistentLane(createdLane, error));
      child.on("close", (code) =>
        this.failPersistentLane(
          createdLane,
          new Error(
            `voice lane exited ${code ?? "unknown"}: ${createdLane.stderr.trim().slice(0, 300)}`,
          ),
        ),
      );
    } else {
      this.opts.onPersistentLaneEvent?.("reused");
    }
    const activeLane = lane;
    if (!activeLane)
      return Promise.reject(new Error("voice lane failed to initialize"));
    if (activeLane.pending)
      return Promise.reject(new Error("voice lane already has an active turn"));
    if (activeLane.idleTimer) clearTimeout(activeLane.idleTimer);
    activeLane.idleTimer = null;

    return new Promise<VoiceReply>((resolve, reject) => {
      let pending!: PersistentTurn;
      const parser = new StreamJsonParser(onDelta, (envelope) =>
        this.completePersistentTurn(activeLane, pending, envelope),
      );
      const timer = setTimeout(() => {
        if (activeLane.pending !== pending) return;
        this.stopPersistentLane(new Error("voice lane turn timed out"));
      }, this.opts.timeoutMs ?? 120_000);
      pending = { parser, resolve, reject, timer };
      activeLane.pending = pending;
      const message = JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: prompt }],
        },
      });
      activeLane.child.stdin.write(`${message}\n`, (error) => {
        if (error)
          this.failPersistentLane(
            activeLane,
            new Error("voice lane input failed", { cause: error }),
          );
      });
    });
  }

  private completePersistentTurn(
    lane: PersistentLane,
    pending: PersistentTurn,
    envelope: StreamEnvelope,
  ): void {
    if (this.persistentLane !== lane || lane.pending !== pending) return;
    clearTimeout(pending.timer);
    lane.pending = null;
    lane.sessionId = envelope.sessionId ?? lane.sessionId;
    this.opts.onPersistentLaneEvent?.("turn-completed");
    pending.resolve({
      text: envelope.text,
      sessionId: envelope.sessionId,
      costUsd: envelope.costUsd,
    });
    const idleMs = Math.max(
      30_000,
      Math.min(30 * 60_000, this.opts.persistentIdleMs ?? 5 * 60_000),
    );
    lane.idleTimer = setTimeout(() => {
      if (this.persistentLane === lane && !lane.pending)
        this.stopPersistentLane(new Error("voice lane idle timeout"));
    }, idleMs);
    lane.idleTimer.unref?.();
  }

  private failPersistentLane(
    lane: PersistentLane,
    error: Error,
    event: "failed" | "stopped" = "failed",
  ): void {
    if (this.persistentLane !== lane) return;
    this.persistentLane = null;
    if (lane.idleTimer) clearTimeout(lane.idleTimer);
    if (lane.pending) {
      clearTimeout(lane.pending.timer);
      const pending = lane.pending;
      lane.pending = null;
      pending.reject(error);
    }
    this.opts.onPersistentLaneEvent?.(event);
  }

  private stopPersistentLane(error: Error): void {
    const lane = this.persistentLane;
    if (!lane) return;
    this.failPersistentLane(lane, error, "stopped");
    this.killProcess(lane.child);
  }
}
