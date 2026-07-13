import { WakeGate } from "./wake-gate";

const log = (...a: unknown[]) => console.log("[VOICE:wake]", ...a);

/** Always-on (opt-in) wake capture: quiet 16kHz mic tap with a ~2s ring
 *  buffer. The WakeGate watches per-frame RMS; on a speech burst it ships the
 *  ring to main for whisper wake-matching. Paused (capture live, sends
 *  dropped) while a voice turn is active. */
export class WakeListener {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: ScriptProcessorNode | null = null;
  private ring: Float32Array[] = [];
  private gate = new WakeGate();
  private running = false;

  constructor(
    private readonly deps: {
      send: (pcm: Float32Array, during: "idle" | "speaking") => void;
      /** Current voice state — recording/thinking windows are dropped;
       *  speaking windows ship tagged for command-only handling (barge-in). */
      state: () => string;
    },
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  private starting = false;

  async start(): Promise<void> {
    // running only flips true AFTER the mic is acquired — a hung/failed
    // getUserMedia must not permanently no-op future start() attempts.
    if (this.running || this.starting) return;
    this.starting = true;
    try {
      this.ring = [];
      this.gate = new WakeGate();
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
    } catch (e) {
      this.starting = false;
      throw e;
    }
    this.ctx = new AudioContext({ sampleRate: 16000 });
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    this.node.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0);
      this.ring.push(new Float32Array(data));
      if (this.ring.length > 8) this.ring.shift(); // 8×256ms ≈ 2.0s
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      const frameMs = (data.length / 16000) * 1000;
      if (this.gate.feed(rms, frameMs) === "snapshot") {
        const st = this.deps.state();
        if (st === "recording" || st === "thinking") return; // mic busy
        const total = this.ring.reduce((n, c) => n + c.length, 0);
        const out = new Float32Array(total);
        let off = 0;
        for (const c of this.ring) {
          out.set(c, off);
          off += c.length;
        }
        const during = st === "speaking" ? "speaking" : "idle";
        log(
          "snapshot →",
          (total / 16000).toFixed(1),
          "s to main",
          `(${during})`,
        );
        this.deps.send(out, during);
      }
    };
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    src.connect(this.node);
    this.node.connect(mute);
    mute.connect(this.ctx.destination);
    this.running = true;
    this.starting = false;
    log("listening (wake word armed)");
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    try {
      if (this.node) this.node.onaudioprocess = null;
      this.node?.disconnect();
      this.stream?.getTracks().forEach((t) => t.stop());
      void this.ctx?.close();
    } catch {
      /* best effort */
    }
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.ring = [];
    log("stopped");
  }
}
