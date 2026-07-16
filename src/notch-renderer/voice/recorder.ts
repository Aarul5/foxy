import { acquireRoutedMicrophone } from "./audio-device-routing";

const log = (...a: unknown[]) => console.log("[VOICE:rec]", ...a);

/**
 * Tap-to-toggle mic recorder: captures 16 kHz mono float32 PCM via the Web Audio
 * API while active, then hands the buffer to the main process for native
 * transcription. No external deps, no WASM, no VAD — just getUserMedia + an
 * AudioContext resampling to 16 kHz. Audio never leaves the machine.
 */
export class Recorder {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: ScriptProcessorNode | null = null;
  private chunks: Float32Array[] = [];

  async start(onFrame?: (rms: number, frameMs: number) => void): Promise<void> {
    this.chunks = [];
    const acquired = await acquireRoutedMicrophone(navigator.mediaDevices, {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
    });
    this.stream = acquired.stream;
    log(`microphone routing=${acquired.routing} headset=${acquired.headset}`);
    // 16 kHz context — Chromium resamples the mic for us, exactly what Whisper wants.
    this.ctx = new AudioContext({ sampleRate: 16000 });
    const src = this.ctx.createMediaStreamSource(this.stream);
    // ScriptProcessor is deprecated but dependency-free and works in Electron.
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    this.node.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0);
      // Copy — the underlying buffer is reused by the audio thread.
      this.chunks.push(new Float32Array(data));
      if (onFrame) {
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        onFrame(Math.sqrt(sum / data.length), (data.length / 16000) * 1000);
      }
    };
    // Route through a muted gain so onaudioprocess fires WITHOUT echoing the
    // mic back to the speakers.
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    src.connect(this.node);
    this.node.connect(mute);
    mute.connect(this.ctx.destination);
    log("recording @", this.ctx.sampleRate, "Hz");
  }

  /** Stop capture, release the mic, and return the captured PCM. */
  stop(): Float32Array {
    try {
      if (this.node) this.node.onaudioprocess = null;
      this.node?.disconnect();
      this.stream?.getTracks().forEach((t) => t.stop());
      void this.ctx?.close();
    } catch {
      /* teardown is best-effort */
    }
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Float32Array(total);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    this.chunks = [];
    this.ctx = null;
    this.stream = null;
    this.node = null;
    log(
      "stopped —",
      out.length,
      "samples (",
      (out.length / 16000).toFixed(1),
      "s)",
    );
    return out;
  }
}
