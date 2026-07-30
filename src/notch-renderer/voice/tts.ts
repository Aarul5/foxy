import { ChunkQueue, SpeechChunk } from "./chunk-queue";
import { SystemSpeechTtsAdapter } from "./system-speech-adapter";
import { BoundedWebAudioSpeaker } from "./bounded-speaker";

export interface TtsOptions {
  unifiedSpeakerEnabled?: () => boolean;
  onUnifiedMetric?: (metric: {
    type:
      | "first-audible"
      | "complete"
      | "flush"
      | "render-reference"
      | "playback-ack";
    value?: unknown;
  }) => void;
}

/** Local Windows TTS via the Web Speech API. Strips markdown first; cancel()
 *  is barge-in. Voice selection prefers the OS default voice (callers/Plan-3
 *  tuning can refine to match the reply language). */
export class Tts {
  private readonly systemSpeech = new SystemSpeechTtsAdapter();
  private readonly speaker: BoundedWebAudioSpeaker;
  private audio: HTMLAudioElement | null = null;

  constructor(private readonly options: TtsOptions = {}) {
    this.speaker = new BoundedWebAudioSpeaker();
  }

  speak(text: string, onEnd?: () => void): void {
    this.systemSpeech.speak(text, onEnd);
  }

  private queue = new ChunkQueue();
  private chunkPlaying = false;
  private onQueueDone: (() => void) | null = null;
  private audibleTurn = "";

  /** Queue/play a streamed speech chunk. Chunks of a newer turn replace the
   *  current queue; stale-turn chunks are dropped; a zero-length final marker
   *  completes the turn. onAllDone fires once the final chunk finishes. */
  playChunk(chunk: SpeechChunk, onAllDone?: () => void): void {
    if (this.options.unifiedSpeakerEnabled?.()) {
      const result = this.speaker.enqueue(chunk, {
        onFirstAudible: () => {
          this.logFirstAudible(chunk);
          this.options.onUnifiedMetric?.({ type: "first-audible" });
        },
        onComplete: () => {
          this.options.onUnifiedMetric?.({ type: "complete" });
          onAllDone?.();
        },
        onDecodeError: (category) =>
          console.log(`[VOICE:tts] unified speaker ${category}`),
        onRenderReference: (value) =>
          this.options.onUnifiedMetric?.({
            type: "render-reference",
            value,
          }),
        onPlaybackAcknowledgement: (value) =>
          this.options.onUnifiedMetric?.({
            type: "playback-ack",
            value,
          }),
      });
      if (result === "capacity") {
        console.log("[VOICE:tts] unified speaker bounded capacity reached");
        this.speaker.flush();
        onAllDone?.();
      }
      return;
    }
    const r = this.queue.push(chunk);
    if (r === "stale" || r === "duplicate") return;
    if (r === "reset") {
      // New turn: silence whatever was playing, keep the fresh queue.
      this.systemSpeech.cancel();
      this.stopAudioElement();
      this.chunkPlaying = false;
      this.audibleTurn = "";
    }
    if (onAllDone) this.onQueueDone = onAllDone;
    console.log(
      `[VOICE:tts] chunk turn=${chunk.turnId} seq=${chunk.seq} ${chunk.bytes.length}b${chunk.final ? " FINAL" : ""}`,
    );
    this.pump();
  }

  private pump(): void {
    if (this.chunkPlaying) return;
    const c = this.queue.next();
    if (!c) {
      if (this.queue.isDone()) {
        const done = this.onQueueDone;
        this.onQueueDone = null;
        done?.();
      }
      return;
    }
    this.chunkPlaying = true;
    const blob = new Blob([c.bytes as BlobPart], {
      type: c.mime || "audio/wav",
    });
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    this.audio = audio;
    const next = () => {
      URL.revokeObjectURL(url);
      if (this.audio === audio) this.audio = null;
      this.chunkPlaying = false;
      this.pump();
    };
    audio.onended = next;
    audio.onerror = () => {
      console.log("[VOICE:tts] chunk playback error");
      next();
    };
    void audio.play().then(
      () => {
        this.logFirstAudible(c);
      },
      (e) => {
        console.log("[VOICE:tts] play() rejected:", e?.message);
        next();
      },
    );
  }

  private stopAudioElement(): void {
    if (this.audio) {
      this.audio.onended = null;
      this.audio.pause();
      this.audio = null;
    }
  }

  cancel(): void {
    console.log("[VOICE:tts] cancel");
    this.systemSpeech.cancel();
    this.queue.clear();
    this.chunkPlaying = false;
    this.onQueueDone = null;
    this.audibleTurn = "";
    this.stopAudioElement();
    const metrics = this.speaker.flush();
    this.options.onUnifiedMetric?.({ type: "flush", value: metrics });
  }

  unifiedMetrics() {
    return this.speaker.metrics();
  }

  setDucked(value: boolean): void {
    this.speaker.setDucked(value);
  }

  private logFirstAudible(c: SpeechChunk): void {
    const key = `${c.turnId}:${c.generation ?? 0}`;
    if (this.audibleTurn === key) return;
    this.audibleTurn = key;
    const now = Date.now();
    const queueMs = c.chunkCreatedAtMs
      ? Math.max(0, now - c.chunkCreatedAtMs)
      : undefined;
    const totalMs = c.turnStartedAtMs
      ? Math.max(0, now - c.turnStartedAtMs)
      : undefined;
    console.log(
      `[VOICE:latency] trace=${c.traceId ?? "legacy"} turn=${c.turnId} generation=${c.generation ?? 0} stage=first-audible queueMs=${queueMs ?? "-"} totalMs=${totalMs ?? "-"}`,
    );
  }
}
