// Foxy Agent — Claude CLI invoker (the real LlmInvoker for batch/extraction).
//
// Spawns the subscription `claude -p --output-format json`, writes the prompt
// on stdin, and returns the result text + usage. This is the BATCH path
// (extraction/classification) — fine on the CLI. The realtime *voice* path
// needs the streaming Messages API instead (see AGENT-PLAN §11), not this.
//
// Electron/CLI-coupled → build-verified; behaviour is exercised live. The
// engine-independent logic (parse/validate/budget) lives in LlmService and is
// unit-tested with a mock invoker.

import { spawn } from "child_process";
import { LlmInvoker, LlmInvokeRequest, LlmResult } from "./types";

export interface ClaudeCliOptions {
  /** Executable; default "claude" (resolved via shell on Windows for .cmd). */
  command?: string;
  /** Optional model override (e.g. a fast tier for snappy extraction). */
  model?: string;
  /** Working directory for the spawn. */
  cwd?: string;
  /** Hard timeout per call. */
  timeoutMs?: number;
  /**
   * Restrict the available toolset to exactly these tool names (e.g. MCP read
   * tools). Omit for a no-tool single-shot call. When set, the model literally
   * cannot use any other tool — so a read-only list makes writes impossible.
   */
  tools?: string[];
  /**
   * Permission mode. Use "bypassPermissions" for autonomous runs so allowed
   * tools execute without a prompt (which would hang headless). Safe when
   * paired with a read-only `tools` allowlist.
   */
  permissionMode?: string;
  /** Cap agentic tool-call iterations. */
  maxTurns?: number;
}

interface ClaudeJsonEnvelope {
  result?: string;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export class ClaudeCliInvoker implements LlmInvoker {
  constructor(private readonly opts: ClaudeCliOptions = {}) {}

  invoke(req: LlmInvokeRequest): Promise<LlmResult> {
    const command = this.opts.command ?? "claude";
    const args = ["-p", "--output-format", "json"];
    if (this.opts.model) args.push("--model", this.opts.model);
    if (req.system) args.push("--append-system-prompt", req.system);
    if (this.opts.permissionMode)
      args.push("--permission-mode", this.opts.permissionMode);
    if (this.opts.maxTurns)
      args.push("--max-turns", String(this.opts.maxTurns));
    // Comma-separated single arg (the CLI accepts comma or space lists) to avoid
    // variadic-flag ambiguity with following flags.
    if (this.opts.tools && this.opts.tools.length)
      args.push("--tools", this.opts.tools.join(","));

    return new Promise<LlmResult>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: this.opts.cwd,
        shell: process.platform === "win32", // resolve claude.cmd on Windows
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(
          new Error(
            `claude CLI timed out after ${this.opts.timeoutMs ?? 120000}ms`,
          ),
        );
      }, this.opts.timeoutMs ?? 120_000);

      child.stdout.on("data", (d) => (stdout += d.toString()));
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            new Error(
              `claude CLI exited ${code}: ${stderr.trim() || stdout.trim() || "no output"}`,
            ),
          );
          return;
        }
        resolve(this.parseEnvelope(stdout));
      });

      child.stdin.write(req.prompt);
      child.stdin.end();
    });
  }

  private parseEnvelope(stdout: string): LlmResult {
    try {
      const env = JSON.parse(stdout) as ClaudeJsonEnvelope;
      return {
        text: env.result ?? stdout,
        usage: {
          costUsd: env.total_cost_usd,
          inputTokens: env.usage?.input_tokens,
          outputTokens: env.usage?.output_tokens,
        },
      };
    } catch {
      // Not the JSON envelope — return raw stdout for the service to parse.
      return { text: stdout };
    }
  }
}
