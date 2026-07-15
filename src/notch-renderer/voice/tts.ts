import { toSpeakable } from "./markdown";
import { ChunkQueue, SpeechChunk } from "./chunk-queue";

/** Local Windows TTS via the Web Speech API. Strips markdown first; cancel()
 *  is barge-in. Voice selection prefers the OS default voice (callers/Plan-3
 *  tuning can refine to match the reply language). */
export class Tts {
  private picked: SpeechSynthesisVoice | null = null;
  private audio: HTMLAudioElement | null = null;

  constructor() {
    // The voice list can populate asynchronously (voiceschanged) — warm the
    // pick once it's ready so the first utterance isn't stuck on the fallback.
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.addEventListener(
        "voiceschanged",
        () => {
          this.picked = this.picked ?? this.pickVoice();
        },
        { once: true },
      );
    }
  }

  private pickVoice(): SpeechSynthesisVoice | null {
    const voices = window.speechSynthesis.getVoices();
    if (!voices.length) return null;
    return voices.find((v) => v.default) ?? voices[0];
  }

  speak(text: string, onEnd?: () => void): void {
    const clean = toSpeakable(text);
    if (!clean) return;
    window.speechSynthesis.cancel(); // never overlap turns
    const u = new SpeechSynthesisUtterance(clean);
    this.picked = this.picked ?? this.pickVoice();
    if (this.picked) u.voice = this.picked;
    u.onerror = (e) => console.log("[VOICE:tts] error", e.error);
    if (onEnd) u.onend = () => onEnd();
    console.log(
      `[VOICE:tts] speaking (voice=${this.picked?.name ?? "default"}, lang=${this.picked?.lang ?? "?"}):`,
      JSON.stringify(clean.slice(0, 80)),
    );
    window.speechSynthesis.speak(u);
  }

  private queue = new ChunkQueue();
  private chunkPlaying = false;
  private onQueueDone: (() => void) | null = null;
  private audibleTurn = "";

  /** Queue/play a streamed speech chunk. Chunks of a newer turn replace the
   *  current queue; stale-turn chunks are dropped; a zero-length final marker
   *  completes the turn. onAllDone fires once the final chunk finishes. */
  playChunk(chunk: SpeechChunk, onAllDone?: () => void): void {
    const r = this.queue.push(chunk);
    if (r === "stale") return;
    if (r === "reset") {
      // New turn: silence whatever was playing, keep the fresh queue.
      window.speechSynthesis.cancel();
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
    window.speechSynthesis.cancel();
    this.queue.clear();
    this.chunkPlaying = false;
    this.onQueueDone = null;
    this.audibleTurn = "";
    this.stopAudioElement();
  }
}
