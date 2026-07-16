import { spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  assertWhisperWorkerAvailable,
  describeWhisperExitFailure,
  describeWhisperSpawnFailure,
} from "./worker-path";

const log = (...a: unknown[]) => console.log("[VOICE:whisper]", ...a);

export interface NativeWhisperOpts {
  /** Python executable; default "python". */
  python?: string;
  /** Absolute path to transcribe_server.py. */
  scriptPath: string;
  /** faster-whisper model name; default "base.en" (English). */
  model?: string;
  cwd?: string;
}

/**
 * Persistent faster-whisper transcription worker (spawned Python). The model is
 * loaded ONCE in the child (~6s) and kept warm; transcribe() writes the PCM to a
 * temp file and round-trips a single line over the worker's stdio. One request
 * in flight at a time (voice is sequential). On-device — audio never leaves.
 */
export class NativeWhisper {
  private child: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private queue: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }> = [];
  private buf = "";

  constructor(private readonly opts: NativeWhisperOpts) {}

  /** Spawn + wait for READY (lazily, once). */
  private ensure(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = new Promise<void>((resolve, reject) => {
      const py = this.opts.python ?? "python";
      const model = this.opts.model ?? "base.en";
      try {
        assertWhisperWorkerAvailable(this.opts.scriptPath);
      } catch (error) {
        reject(error);
        return;
      }
      log("spawning worker:", py, this.opts.scriptPath, model);
      const child = spawn(py, [this.opts.scriptPath, model], {
        cwd: this.opts.cwd,
        windowsHide: true,
        env: {
          ...process.env,
          HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
          PYTHONIOENCODING: "utf-8",
        },
      });
      this.child = child;
      let started = false;
      let startupStderr = "";
      child.stdout?.on("data", (d: Buffer) => {
        this.buf += d.toString("utf-8");
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, nl).replace(/\r$/, "");
          this.buf = this.buf.slice(nl + 1);
          if (!started && line === "READY") {
            started = true;
            log("worker ready");
            resolve();
            continue;
          }
          const request = this.queue.shift();
          if (request) request.resolve(line);
        }
      });
      child.stderr?.on("data", (d: Buffer) => {
        const text = d.toString();
        if (!started) startupStderr += text;
        log("worker stderr:", text.trim().slice(0, 200));
      });
      child.stdin?.on("error", (error: Error) => {
        // stdin is a separate socket; its EPIPE is not guaranteed to surface
        // through ChildProcess#error and would otherwise be process-fatal.
        log("worker pipe error:", error);
        const failure = new Error("whisper worker pipe failed", {
          cause: error,
        });
        this.rejectPending(failure);
        if (!started) reject(failure);
      });
      child.on("error", (e) => {
        log("spawn error:", e);
        this.rejectPending(new Error("whisper worker error", { cause: e }));
        if (!started) reject(describeWhisperSpawnFailure(py, e));
      });
      child.on("close", (code) => {
        log("worker exited", code);
        this.rejectPending(new Error(`whisper worker exited (${code ?? "unknown"})`));
        this.child = null;
        this.ready = null;
        if (!started)
          reject(describeWhisperExitFailure(code, startupStderr));
      });
    });
    const ready = this.ready;
    void ready.catch(() => {
      if (this.ready === ready) this.ready = null;
    });
    return ready;
  }

  /** Transcribe 16kHz mono float32 PCM → text (may be empty). */
  async transcribe(pcm: Float32Array): Promise<string> {
    await this.ensure();
    if (!this.child?.stdin) throw new Error("whisper worker not running");
    const tmp = path.join(
      os.tmpdir(),
      `foxy-voice-${process.pid}-${Date.now()}.f32`,
    );
    fs.writeFileSync(
      tmp,
      Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength),
    );
    try {
      const line = await new Promise<string>((resolve, reject) => {
        this.queue.push({ resolve, reject });
        try {
          this.child!.stdin!.write(tmp + "\n");
        } catch (error) {
          this.queue.pop();
          reject(new Error("failed to write to whisper worker", { cause: error }));
        }
      });
      if (line.startsWith("OK\t")) return line.slice(3);
      if (line === "OK") return "";
      throw new Error(line.replace(/^ERR\t?/, ""));
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* best effort */
      }
    }
  }

  /** Pre-spawn the worker and force the model load with 0.3s of silence, so
   *  the first real utterance doesn't pay the ~6-8s cold start. Idempotent. */
  async warmup(): Promise<void> {
    try {
      const transcript = await this.transcribe(new Float32Array(4800));
      log("warm (silence →", JSON.stringify(transcript), ")");
    } catch (error) {
      log("warmup failed:", String(error));
      throw error;
    }
  }

  dispose(): void {
    this.rejectPending(new Error("whisper worker disposed"));
    this.child?.kill();
    this.child = null;
    this.ready = null;
  }

  private rejectPending(error: Error): void {
    for (const request of this.queue.splice(0)) request.reject(error);
  }
}
