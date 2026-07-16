import { randomUUID } from "crypto";
import { spawn, type ChildProcess } from "child_process";
import type { VoiceTurnContext } from "../../../../shared/voice-orchestration";
import type { VoiceAudioInputFrame } from "../providers/types";
import {
  assertWhisperWorkerAvailable,
  describeWhisperExitFailure,
  describeWhisperSpawnFailure,
} from "./worker-path";

export const WHISPER_FRAMED_PROTOCOL_VERSION = 1;
export const WHISPER_FRAMED_MAX_COMMAND_BYTES = 4096;
const MAX_RESULT_LINE_BYTES = 65_536;

export type FramedWhisperResultKind =
  | "partial"
  | "final"
  | "cancelled"
  | "error";

export interface FramedWhisperResult {
  type: "result";
  kind: FramedWhisperResultKind;
  turnId: number;
  generation: number;
  sequence: number;
  text?: string;
}

export type FramedWhisperMessage =
  | FramedWhisperResult
  | { type: "initialized"; protocol: number }
  | { type: "health"; requestId: string; state: "healthy" };

export class FramedProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FramedProtocolError";
  }
}

export class WhisperFramedProtocolDecoder {
  private buffer = "";

  feed(chunk: Buffer | string): Array<"READY" | FramedWhisperMessage> {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_RESULT_LINE_BYTES * 2) {
      this.buffer = "";
      throw new FramedProtocolError("Whisper worker output buffer exceeded limit");
    }
    const messages: Array<"READY" | FramedWhisperMessage> = [];
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      if (line === "READY") {
        messages.push("READY");
        continue;
      }
      if (Buffer.byteLength(line, "utf8") > MAX_RESULT_LINE_BYTES) {
        throw new FramedProtocolError("Whisper worker result line exceeded limit");
      }
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new FramedProtocolError("Whisper worker returned malformed JSON");
      }
      messages.push(validateMessage(value));
    }
    return messages;
  }
}

function boundedInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function validateMessage(value: unknown): FramedWhisperMessage {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new FramedProtocolError("Whisper worker message is not an object");
  const message = value as Record<string, unknown>;
  if (message.type === "initialized") {
    if (message.protocol !== WHISPER_FRAMED_PROTOCOL_VERSION)
      throw new FramedProtocolError("Whisper worker protocol version mismatch");
    return { type: "initialized", protocol: WHISPER_FRAMED_PROTOCOL_VERSION };
  }
  if (message.type === "health") {
    if (
      typeof message.requestId !== "string" ||
      message.requestId.length < 1 ||
      message.requestId.length > 64 ||
      message.state !== "healthy"
    ) {
      throw new FramedProtocolError("Whisper worker health message is invalid");
    }
    return {
      type: "health",
      requestId: message.requestId,
      state: "healthy",
    };
  }
  if (
    message.type !== "result" ||
    (message.kind !== "partial" &&
      message.kind !== "final" &&
      message.kind !== "cancelled" &&
      message.kind !== "error") ||
    !boundedInteger(message.turnId) ||
    !boundedInteger(message.generation) ||
    !boundedInteger(message.sequence)
  ) {
    throw new FramedProtocolError("Whisper worker result message is invalid");
  }
  if (
    (message.kind === "partial" || message.kind === "final") &&
    (typeof message.text !== "string" || message.text.length > 16_000)
  ) {
    throw new FramedProtocolError("Whisper worker transcript is invalid");
  }
  const text =
    message.kind === "partial" || message.kind === "final"
      ? (message.text as string)
      : undefined;
  return {
    type: "result",
    kind: message.kind,
    turnId: message.turnId,
    generation: message.generation,
    sequence: message.sequence,
    text,
  };
}

export function encodeFramedCommand(command: Record<string, unknown>): string {
  const line = JSON.stringify(command);
  if (Buffer.byteLength(line, "utf8") > WHISPER_FRAMED_MAX_COMMAND_BYTES) {
    throw new FramedProtocolError("Whisper worker command exceeded limit");
  }
  return `${line}\n`;
}

class AsyncResultQueue implements AsyncIterable<FramedWhisperResult> {
  private values: FramedWhisperResult[] = [];
  private waiters: Array<{
    resolve: (value: IteratorResult<FramedWhisperResult>) => void;
    reject: (error: Error) => void;
  }> = [];
  private closed = false;
  private failure: Error | null = null;

  push(value: FramedWhisperResult): void {
    if (this.closed || this.failure) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value, done: false });
    else this.values.push(value);
    if (value.kind === "final" || value.kind === "cancelled" || value.kind === "error")
      this.close();
  }

  fail(error: Error): void {
    if (this.closed || this.failure) return;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<FramedWhisperResult> {
    return {
      next: () => {
        if (this.values.length)
          return Promise.resolve({ value: this.values.shift()!, done: false });
        if (this.failure) return Promise.reject(this.failure);
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) =>
          this.waiters.push({ resolve, reject }),
        );
      },
      return: async () => {
        this.close();
        return { value: undefined, done: true };
      },
    };
  }
}

export interface FramedWhisperWorkerOptions {
  python?: string;
  scriptPath: string;
  model?: string;
  cwd?: string;
  spawnProcess?: typeof spawn;
  newRequestId?: () => string;
  startupTimeoutMs?: number;
}

export interface FramedWhisperTurn {
  push(frame: VoiceAudioInputFrame): Promise<void>;
  endpoint(): Promise<void>;
  cancel(): Promise<void>;
  events: AsyncIterable<FramedWhisperResult>;
}

export class FramedWhisperWorker {
  private child: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private decoder = new WhisperFramedProtocolDecoder();
  private turns = new Map<string, AsyncResultQueue>();
  private healthRequests = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private intentionalStop = false;
  private processGeneration = 0;
  private initialized = false;

  constructor(private readonly options: FramedWhisperWorkerOptions) {}

  isWarm(): boolean {
    return this.child !== null && this.initialized;
  }

  async warmup(): Promise<void> {
    await this.ensure();
  }

  async checkHealth(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error("streaming Whisper health cancelled");
    await this.ensure();
    const requestId = (this.options.newRequestId ?? randomUUID)();
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        this.healthRequests.delete(requestId);
        reject(new Error("streaming Whisper health cancelled"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        cleanup();
        this.healthRequests.delete(requestId);
        reject(new Error("streaming Whisper health timed out"));
      }, 2_000);
      signal.addEventListener("abort", onAbort, { once: true });
      this.healthRequests.set(requestId, {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        timer,
      });
      void this.write({ type: "health", requestId }).catch((error) => {
        cleanup();
        this.healthRequests.delete(requestId);
        reject(error);
      });
    });
  }

  async startTurn(
    context: VoiceTurnContext,
    language?: string,
  ): Promise<FramedWhisperTurn> {
    await this.ensure();
    if (this.turns.size)
      throw new FramedProtocolError("Streaming Whisper already has an active turn");
    const key = this.turnKey(context.turnId, context.generation);
    const queue = new AsyncResultQueue();
    this.turns.set(key, queue);
    try {
      await this.write({
        type: "start",
        turnId: context.turnId,
        generation: context.generation,
        language,
      });
    } catch (error) {
      this.turns.delete(key);
      queue.fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    let endpointSent = false;
    let cancelled = false;
    return {
      events: queue,
      push: async (frame) => {
        if (endpointSent || cancelled)
          throw new FramedProtocolError("Streaming Whisper turn ended");
        if (
          frame.sampleRate !== 16_000 ||
          frame.channels !== 1 ||
          frame.encoding !== "pcm_f32le" ||
          frame.data.byteLength !== 1280 ||
          !Number.isSafeInteger(frame.sequence) ||
          frame.sequence < 0
        ) {
          throw new FramedProtocolError("Streaming Whisper audio frame is invalid");
        }
        await this.write({
          type: "audio",
          turnId: context.turnId,
          generation: context.generation,
          sequence: frame.sequence,
          pcm: Buffer.from(
            frame.data.buffer,
            frame.data.byteOffset,
            frame.data.byteLength,
          ).toString("base64"),
        });
      },
      endpoint: async () => {
        if (endpointSent || cancelled) return;
        endpointSent = true;
        await this.write({
          type: "endpoint",
          turnId: context.turnId,
          generation: context.generation,
        });
      },
      cancel: async () => {
        if (cancelled) return;
        cancelled = true;
        await this.write({
          type: "cancel",
          turnId: context.turnId,
          generation: context.generation,
        }).catch(() => {});
        queue.close();
        this.turns.delete(key);
      },
    };
  }

  async restart(): Promise<void> {
    this.dispose();
    await this.ensure();
  }

  dispose(): void {
    this.processGeneration++;
    this.intentionalStop = true;
    this.readyReject?.(new Error("streaming Whisper worker disposed"));
    if (this.child?.stdin) {
      try {
        this.child.stdin.write(encodeFramedCommand({ type: "shutdown" }));
      } catch {
        // Best effort.
      }
    }
    this.child?.kill();
    this.failAll(new Error("streaming Whisper worker disposed"));
    this.child = null;
    this.ready = null;
    this.initialized = false;
    this.readyResolve = null;
    this.readyReject = null;
    this.decoder = new WhisperFramedProtocolDecoder();
  }

  private ensure(): Promise<void> {
    if (this.ready) return this.ready;
    this.intentionalStop = false;
    const processGeneration = ++this.processGeneration;
    assertWhisperWorkerAvailable(this.options.scriptPath);
    const python = this.options.python ?? "python";
    const model = this.options.model ?? "base.en";
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      const spawnProcess = this.options.spawnProcess ?? spawn;
      let child: ChildProcess;
      try {
        child = spawnProcess(python, [this.options.scriptPath, model], {
          cwd: this.options.cwd,
          windowsHide: true,
          env: {
            ...process.env,
            HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
            PYTHONIOENCODING: "utf-8",
          },
        });
      } catch (error) {
        reject(
          describeWhisperSpawnFailure(
            python,
            error instanceof Error ? error : new Error(String(error)),
          ),
        );
        return;
      }
      this.child = child;
      let startupStderr = "";
      let started = false;
      let initializeSent = false;
      const startupTimeoutMs = Math.max(
        1_000,
        Math.min(120_000, this.options.startupTimeoutMs ?? 90_000),
      );
      const timeout = setTimeout(() => {
        if (started) return;
        reject(new Error("streaming Whisper worker startup timed out"));
        child.kill();
      }, startupTimeoutMs);
      child.stdin?.on("error", (error: Error) => {
        // ChildProcess does not forward stdin socket errors to child.on(error).
        // Without this listener an asynchronous EPIPE is process-fatal.
        clearTimeout(timeout);
        if (processGeneration !== this.processGeneration) return;
        const failure = new Error("streaming Whisper worker pipe failed", {
          cause: error,
        });
        if (!started) this.readyReject?.(failure);
        if (!this.intentionalStop) this.failAll(failure);
        if (this.child === child) {
          this.child = null;
          this.ready = null;
          this.initialized = false;
        }
        try {
          child.kill();
        } catch {
          // The pipe is already gone; process teardown is best effort.
        }
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        if (processGeneration !== this.processGeneration) return;
        try {
          for (const message of this.decoder.feed(chunk)) {
            if (message === "READY") {
              if (!initializeSent) {
                initializeSent = true;
                child.stdin?.write(
                  encodeFramedCommand({
                    type: "initialize",
                    protocol: WHISPER_FRAMED_PROTOCOL_VERSION,
                  }),
                );
              }
            } else if (message.type === "initialized") {
              started = true;
              this.initialized = true;
              clearTimeout(timeout);
              this.readyResolve?.();
            } else {
              this.routeMessage(message);
            }
          }
        } catch (error) {
          this.failAll(
            error instanceof Error ? error : new Error("Whisper protocol failed"),
          );
          child.kill();
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (processGeneration !== this.processGeneration) return;
        if (!started) startupStderr += chunk.toString("utf8").slice(0, 500);
      });
      child.on("error", (error) => {
        clearTimeout(timeout);
        if (processGeneration !== this.processGeneration) return;
        if (!started)
          this.readyReject?.(describeWhisperSpawnFailure(python, error));
        this.failAll(new Error("streaming Whisper worker error", { cause: error }));
      });
      child.on("close", (code) => {
        clearTimeout(timeout);
        if (processGeneration !== this.processGeneration) return;
        if (!started && !this.intentionalStop)
          this.readyReject?.(describeWhisperExitFailure(code, startupStderr));
        if (!this.intentionalStop)
          this.failAll(new Error(`streaming Whisper worker exited (${code ?? "unknown"})`));
        this.child = null;
        this.ready = null;
        this.initialized = false;
      });
    });
    const ready = this.ready;
    void ready.catch(() => {
      if (this.ready === ready) this.ready = null;
    });
    return ready;
  }

  private routeMessage(message: FramedWhisperMessage): void {
    if (message.type === "health") {
      const request = this.healthRequests.get(message.requestId);
      if (!request) return;
      clearTimeout(request.timer);
      this.healthRequests.delete(message.requestId);
      request.resolve();
      return;
    }
    if (message.type !== "result") return;
    const key = this.turnKey(message.turnId, message.generation);
    const queue = this.turns.get(key);
    if (!queue) return;
    queue.push(message);
    if (
      message.kind === "final" ||
      message.kind === "cancelled" ||
      message.kind === "error"
    ) {
      this.turns.delete(key);
    }
  }

  private async write(command: Record<string, unknown>): Promise<void> {
    await this.ensure();
    const stdin = this.child?.stdin;
    if (!stdin) throw new Error("streaming Whisper worker is unavailable");
    const line = encodeFramedCommand(command);
    if (stdin.write(line)) return;
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        stdin.removeListener("drain", onDrain);
        stdin.removeListener("error", onError);
      };
      stdin.once("drain", onDrain);
      stdin.once("error", onError);
    });
  }

  private failAll(error: Error): void {
    for (const queue of this.turns.values()) queue.fail(error);
    this.turns.clear();
    for (const request of this.healthRequests.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.healthRequests.clear();
  }

  private turnKey(turnId: number, generation: number): string {
    return `${turnId}:${generation}`;
  }
}
