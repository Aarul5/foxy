import {
  fork,
  type ChildProcess,
  type ForkOptions,
} from "child_process";
import { randomUUID } from "crypto";
import * as path from "path";
import {
  EXECUTOR_HOST_MAX_MESSAGE_BYTES,
  EXECUTOR_HOST_SCHEMA_VERSION,
  type CompensateFileWritePayload,
  type ExecuteFileWritePayload,
  type ExecutorHostOperation,
  type ExecutorHostRequest,
  type ExecutorHostResponse,
  type FileWriteExecutor,
  type FileWriteEvidence,
  type VerifyFileWritePayload,
} from "./executor-host-contracts";

type ForkProcess = (
  modulePath: string,
  args: readonly string[],
  options: ForkOptions,
) => ChildProcess;

export interface NodeExecutorHostClientOptions {
  hostModulePath: string;
  backupRoot: string;
  executablePath?: string;
  now?: () => number;
  requestIdFactory?: () => string;
  forkProcess?: ForkProcess;
  verificationTimeoutMs?: number;
}

/**
 * One request per shell-free child process. The child receives no stdin,
 * stdout, inherited Electron handles, or application object graph—only one
 * bounded typed IPC request and a fixed private backup root.
 */
export class NodeExecutorHostClient
  implements FileWriteExecutor
{
  private readonly now: () => number;
  private readonly requestIdFactory: () => string;
  private readonly forkProcess: ForkProcess;
  private readonly verificationTimeoutMs: number;

  constructor(
    private readonly options: NodeExecutorHostClientOptions,
  ) {
    validateOptions(options);
    this.now = options.now ?? Date.now;
    this.requestIdFactory =
      options.requestIdFactory ?? randomUUID;
    this.forkProcess =
      options.forkProcess ??
      ((modulePath, args, forkOptions) =>
        fork(modulePath, [...args], forkOptions));
    this.verificationTimeoutMs =
      options.verificationTimeoutMs ?? 5_000;
  }

  execute(
    payload: ExecuteFileWritePayload,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<ExecutorHostResponse> {
    return this.request(
      "developer.write_text_file.execute",
      payload,
      signal,
      deadlineAt,
    );
  }

  verify(
    payload: VerifyFileWritePayload,
  ): Promise<ExecutorHostResponse> {
    const abort = new AbortController();
    return this.request(
      "developer.write_text_file.verify",
      payload,
      abort.signal,
      this.now() + this.verificationTimeoutMs,
    );
  }

  compensate(
    payload: CompensateFileWritePayload,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<ExecutorHostResponse> {
    return this.request(
      "developer.write_text_file.compensate",
      payload,
      signal,
      deadlineAt,
    );
  }

  private request(
    operation: ExecutorHostOperation,
    payload: ExecutorHostRequest["payload"],
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<ExecutorHostResponse> {
    if (
      !(signal instanceof AbortSignal) ||
      !Number.isSafeInteger(deadlineAt) ||
      deadlineAt <= this.now()
    ) {
      return Promise.reject(
        new Error("Invalid executor host deadline"),
      );
    }
    const request = {
      schemaVersion: EXECUTOR_HOST_SCHEMA_VERSION,
      requestId: this.requestIdFactory(),
      operation,
      payload,
    } as ExecutorHostRequest;
    validateOutboundRequest(request);
    if (signal.aborted) {
      return Promise.reject(
        new Error("Executor host request aborted"),
      );
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let child: ChildProcess;
      const finish = (
        error?: Error,
        response?: ExecutorHostResponse,
      ) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        child.removeAllListeners("message");
        child.removeAllListeners("error");
        child.removeAllListeners("exit");
        const settle = () => {
          if (error) reject(error);
          else resolve(response!);
        };
        if (child.exitCode !== null) {
          settle();
          return;
        }
        const force = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill("SIGKILL");
          }
        }, 1_000);
        child.once("exit", () => {
          clearTimeout(force);
          settle();
        });
        if (child.connected) child.disconnect();
        child.kill();
      };
      const abort = () =>
        finish(new Error("Executor host request aborted"));
      try {
        child = this.forkProcess(
          this.options.hostModulePath,
          [],
          {
            execPath:
              this.options.executablePath ?? process.execPath,
            cwd: path.dirname(
              this.options.hostModulePath,
            ),
            env: {
              ...safeHostEnvironment(),
              ELECTRON_RUN_AS_NODE: "1",
              FOXY_EXECUTOR_BACKUP_ROOT:
                this.options.backupRoot,
            },
            serialization: "json",
            stdio: ["ignore", "ignore", "ignore", "ipc"],
          },
        );
      } catch {
        reject(new Error("Executor host failed to spawn"));
        return;
      }
      child.once("error", () =>
        finish(new Error("Executor host process error")),
      );
      child.once("exit", () => {
        if (!settled) {
          finish(
            new Error(
              "Executor host exited without a response",
            ),
          );
        }
      });
      child.on("message", (value: unknown) => {
        try {
          const response = validateHostResponse(
            value,
            request.requestId,
          );
          finish(undefined, response);
        } catch {
          finish(
            new Error("Executor host response invalid"),
          );
        }
      });
      signal.addEventListener("abort", abort, {
        once: true,
      });
      timer = setTimeout(
        () =>
          finish(
            new Error("Executor host request timed out"),
          ),
        Math.max(1, deadlineAt - this.now()),
      );
      child.send(request, (error) => {
        if (error) {
          finish(
            new Error("Executor host IPC send failed"),
          );
        }
      });
    });
  }
}

function validateOptions(
  options: NodeExecutorHostClientOptions,
): void {
  if (
    !options ||
    typeof options.hostModulePath !== "string" ||
    !path.isAbsolute(options.hostModulePath) ||
    path.extname(options.hostModulePath).toLowerCase() !==
      ".js" ||
    typeof options.backupRoot !== "string" ||
    !path.isAbsolute(options.backupRoot) ||
    (options.executablePath !== undefined &&
      (!path.isAbsolute(options.executablePath) ||
        /[\u0000\r\n]/u.test(
          options.executablePath,
        ))) ||
    (options.verificationTimeoutMs !== undefined &&
      (!Number.isSafeInteger(
        options.verificationTimeoutMs,
      ) ||
        options.verificationTimeoutMs < 100 ||
        options.verificationTimeoutMs > 30_000)) ||
    (options.forkProcess !== undefined &&
      typeof options.forkProcess !== "function")
  ) {
    throw new Error("Invalid executor host client options");
  }
}

function validateOutboundRequest(
  request: ExecutorHostRequest,
): void {
  const bytes = Buffer.byteLength(
    JSON.stringify(request),
    "utf8",
  );
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(
      request.requestId,
    ) ||
    bytes > EXECUTOR_HOST_MAX_MESSAGE_BYTES
  ) {
    throw new Error("Invalid bounded executor request");
  }
}

function validateHostResponse(
  value: unknown,
  requestId: string,
): ExecutorHostResponse {
  const bytes = Buffer.byteLength(
    JSON.stringify(value),
    "utf8",
  );
  if (
    !value ||
    typeof value !== "object" ||
    bytes > EXECUTOR_HOST_MAX_MESSAGE_BYTES
  ) {
    throw new Error("Invalid executor host response");
  }
  const response = value as ExecutorHostResponse;
  if (
    response.schemaVersion !==
      EXECUTOR_HOST_SCHEMA_VERSION ||
    response.requestId !== requestId ||
    !["ok", "failed_final", "unknown"].includes(
      response.status,
    ) ||
    typeof response.category !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(
      response.category,
    ) ||
    (response.status === "ok" && !response.result)
  ) {
    throw new Error("Invalid executor host response");
  }
  if (
    response.status === "ok" &&
    !validEvidence(response.result)
  ) {
    throw new Error("Invalid executor host evidence");
  }
  return response;
}

function validEvidence(
  value: FileWriteEvidence,
): boolean {
  return (
    !!value &&
    /^write-[a-f0-9]{40}$/.test(value.operationId) &&
    /^[a-f0-9]{64}$/.test(value.workspaceId) &&
    /^[a-f0-9]{64}$/.test(value.fileId) &&
    typeof value.relativePath === "string" &&
    value.relativePath.length >= 1 &&
    value.relativePath.length <= 500 &&
    (value.previousSha256 === "absent" ||
      /^[a-f0-9]{64}$/.test(value.previousSha256)) &&
    /^[a-f0-9]{64}$/.test(value.currentSha256) &&
    Number.isSafeInteger(value.byteLength) &&
    value.byteLength >= 0 &&
    value.byteLength <= 16 * 1024 &&
    Number.isSafeInteger(value.committedAt) &&
    value.committedAt > 0
  );
}

function safeHostEnvironment(): NodeJS.ProcessEnv {
  const output: NodeJS.ProcessEnv = {};
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "PATH",
    "PATHEXT",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
  ]) {
    const value = process.env[key];
    if (value !== undefined) output[key] = value;
  }
  return output;
}
