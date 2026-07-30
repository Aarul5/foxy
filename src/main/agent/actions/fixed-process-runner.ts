import { spawn } from "child_process";
import * as path from "path";

export interface FixedProcessRequest {
  executablePath: string;
  arguments: readonly string[];
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
  environment?: Readonly<Record<string, string>>;
}

export interface FixedProcessResult {
  exitCode: number | null;
  termination:
    | "exit"
    | "timeout"
    | "aborted"
    | "output_limit"
    | "spawn_error";
  stdout: string;
  stderr: string;
  outputBytes: number;
  startedAt: number;
  finishedAt: number;
  errorCategory?: string;
}

export interface FixedProcessRunner {
  run(request: FixedProcessRequest): Promise<FixedProcessResult>;
}

/**
 * Shell-free bounded child process runner. The descriptor supplies an absolute
 * executable path and fixed argument array; untrusted input can never become a
 * command line string.
 */
export class NodeFixedProcessRunner implements FixedProcessRunner {
  async run(
    request: FixedProcessRequest,
  ): Promise<FixedProcessResult> {
    validateRequest(request);
    const startedAt = Date.now();
    if (request.signal.aborted) {
      return {
        exitCode: null,
        termination: "aborted",
        stdout: "",
        stderr: "",
        outputBytes: 0,
        startedAt,
        finishedAt: Date.now(),
      };
    }
    return new Promise((resolve) => {
      let settled = false;
      let termination: FixedProcessResult["termination"] = "exit";
      let outputBytes = 0;
      let capturedBytes = 0;
      let timer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const child = spawn(
        request.executablePath,
        [...request.arguments],
        {
          cwd: request.cwd,
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...safeProcessEnvironment(),
            ...request.environment,
          },
        },
      );

      const finish = (
        exitCode: number | null,
        errorCategory?: string,
      ) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        request.signal.removeEventListener("abort", abort);
        resolve({
          exitCode,
          termination,
          stdout: boundedDecode(
            stdout,
            request.maxOutputBytes,
          ),
          stderr: boundedDecode(
            stderr,
            request.maxOutputBytes,
          ),
          outputBytes,
          startedAt,
          finishedAt: Date.now(),
          ...(errorCategory ? { errorCategory } : {}),
        });
      };
      const stop = (
        reason: Exclude<
          FixedProcessResult["termination"],
          "exit" | "spawn_error"
        >,
      ) => {
        if (settled) return;
        termination = reason;
        child.kill();
        killTimer = setTimeout(() => {
          if (settled) return;
          child.kill("SIGKILL");
          finish(null, "kill_grace_elapsed");
        }, 1_000);
      };
      const capture = (target: Buffer[], value: Buffer) => {
        if (settled) return;
        outputBytes += value.byteLength;
        const remaining =
          request.maxOutputBytes - capturedBytes;
        if (remaining > 0) {
          const bounded =
            value.byteLength <= remaining
              ? value
              : value.subarray(0, remaining);
          target.push(bounded);
          capturedBytes += bounded.byteLength;
        }
        if (outputBytes > request.maxOutputBytes) {
          stop("output_limit");
        }
      };
      child.stdout?.on("data", (value: Buffer) =>
        capture(stdout, Buffer.from(value)),
      );
      child.stderr?.on("data", (value: Buffer) =>
        capture(stderr, Buffer.from(value)),
      );
      child.on("error", (error) => {
        termination = "spawn_error";
        finish(null, error.name);
      });
      child.on("close", (code) => finish(code));
      const abort = () => stop("aborted");
      request.signal.addEventListener("abort", abort, {
        once: true,
      });
      timer = setTimeout(
        () => stop("timeout"),
        request.timeoutMs,
      );
    });
  }
}

function validateRequest(request: FixedProcessRequest): void {
  if (
    !request ||
    typeof request.executablePath !== "string" ||
    !path.isAbsolute(request.executablePath) ||
    /[\u0000\r\n]/u.test(request.executablePath) ||
    !Array.isArray(request.arguments) ||
    request.arguments.length > 64 ||
    request.arguments.some(
      (argument) =>
        typeof argument !== "string" ||
        argument.length > 2_000 ||
        argument.includes("\0"),
    ) ||
    typeof request.cwd !== "string" ||
    !path.isAbsolute(request.cwd) ||
    !Number.isSafeInteger(request.timeoutMs) ||
    request.timeoutMs < 100 ||
    request.timeoutMs > 300_000 ||
    !Number.isSafeInteger(request.maxOutputBytes) ||
    request.maxOutputBytes < 1_024 ||
    request.maxOutputBytes > 1024 * 1024 ||
    !(request.signal instanceof AbortSignal) ||
    (request.environment !== undefined &&
      Object.entries(request.environment).some(
        ([key, value]) =>
          !/^[A-Z][A-Z0-9_]{0,63}$/i.test(key) ||
          typeof value !== "string" ||
          value.length > 8_192 ||
          value.includes("\0"),
      ))
  ) {
    throw new Error("Invalid fixed process request");
  }
}

function safeProcessEnvironment(): NodeJS.ProcessEnv {
  const allowed = [
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "PATH",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
  ];
  const output: NodeJS.ProcessEnv = {};
  for (const key of allowed) {
    const value = process.env[key];
    if (value !== undefined) output[key] = value;
  }
  return output;
}

function boundedDecode(
  chunks: Buffer[],
  maxBytes: number,
): string {
  return Buffer.concat(chunks)
    .subarray(0, maxBytes)
    .toString("utf8");
}
