import { WakeGate } from "./wake-gate";
import {
  sharedMicrophoneAudioEdge,
  type AudioEdgeEvent,
  type SharedMicrophoneAudioEdge,
} from "./audio-edge";
import type { LogicalCaptureFrame } from "./audio-frame";
import type { DuplexMode } from "./duplex-governor";
import { acquireRoutedMicrophone } from "./audio-device-routing";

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
  private ringSamples = 0;
  private gate = new WakeGate();
  private running = false;
  private edgeUnsubscribe: (() => void) | null = null;
  private startGeneration = 0;

  constructor(
    private readonly deps: {
      send: (
        pcm: Float32Array,
        during: "idle" | "speaking",
        duplexMode: DuplexMode,
        preempted: boolean,
      ) => void;
      /** Current voice state — recording/thinking windows are dropped;
       *  speaking windows ship tagged for command-only handling (barge-in). */
      state: () => string;
      useAudioWorklet?: () => boolean;
      edge?: SharedMicrophoneAudioEdge;
      onEvent?: (event: AudioEdgeEvent) => void;
      observeDuplexFrame?: (frame: Pick<LogicalCaptureFrame, "rms" | "clippedSamples">) => void;
      duplexMode?: () => DuplexMode;
      consumeAcceptedBarge?: () => boolean;
      /** V3 owns ordinary engaged-session turns; keep this listener only for
       * measured overlap/barge-in while the assistant is speaking. */
      continuousIdleCapture?: () => boolean;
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
    const generation = ++this.startGeneration;
    this.starting = true;
    this.ring = [];
    this.ringSamples = 0;
    this.gate = new WakeGate();
    if (this.deps.useAudioWorklet?.()) {
      try {
        const unsubscribe = await (
          this.deps.edge ?? sharedMicrophoneAudioEdge
        ).subscribe({
          onFrame: (frame) => {
            this.deps.observeDuplexFrame?.(frame);
            this.handleFrame(frame.data, frame.rms, frame.durationMs);
          },
          onEvent: (event) => this.deps.onEvent?.(event),
        });
        if (generation !== this.startGeneration) {
          unsubscribe();
          this.starting = false;
          return;
        }
        this.edgeUnsubscribe = unsubscribe;
        this.running = true;
        this.starting = false;
        log("listening (shared AudioWorklet wake gate)");
        return;
      } catch (error) {
        this.starting = false;
        throw error;
      }
    }
    try {
      const acquired = await acquireRoutedMicrophone(navigator.mediaDevices, {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      });
      this.stream = acquired.stream;
      log(`microphone routing=${acquired.routing} headset=${acquired.headset}`);
    } catch (e) {
      this.starting = false;
      throw e;
    }
    if (generation !== this.startGeneration) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
      this.starting = false;
      return;
    }
    this.ctx = new AudioContext({ sampleRate: 16000 });
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    this.node.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      const frameMs = (data.length / 16000) * 1000;
      this.handleFrame(new Float32Array(data), rms, frameMs);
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
    this.startGeneration++;
    this.starting = false;
    this.edgeUnsubscribe?.();
    this.edgeUnsubscribe = null;
    if (!this.running && !this.stream && !this.ctx) return;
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
    this.ringSamples = 0;
    log("stopped");
  }

  private handleFrame(data: Float32Array, rms: number, frameMs: number): void {
    this.ring.push(data);
    this.ringSamples += data.length;
    while (this.ringSamples > 32_000 && this.ring.length > 1) {
      this.ringSamples -= this.ring.shift()!.length;
    }
    if (this.gate.feed(rms, frameMs) !== "snapshot") return;
    const state = this.deps.state();
    if (state === "recording" || state === "thinking") return;
    if (state === "idle" && this.deps.continuousIdleCapture?.()) return;
    const preempted = this.deps.consumeAcceptedBarge?.() === true;
    const mode = preempted ? "full" : (this.deps.duplexMode?.() ?? "command");
    const duringSpeaking = state === "speaking" || preempted;
    if (duringSpeaking && mode === "half") return;
    const out = new Float32Array(this.ringSamples);
    let offset = 0;
    for (const chunk of this.ring) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    const during = duringSpeaking ? "speaking" : "idle";
    log(
      "snapshot →",
      (this.ringSamples / 16_000).toFixed(1),
      "s to main",
      `(${during})`,
    );
    this.deps.send(out, during, mode, preempted);
  }
}
