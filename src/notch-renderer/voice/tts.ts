import { toSpeakable } from "./markdown";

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

  /** Play pre-synthesized audio bytes (remote TTS). Replaces any current audio. */
  playAudio(bytes: Uint8Array, mime: string, onEnd?: () => void): void {
    this.cancel(); // stop local speech / prior clip
    const blob = new Blob([bytes as BlobPart], { type: mime || "audio/mpeg" });
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    this.audio = audio;
    const done = () => {
      URL.revokeObjectURL(url);
      if (this.audio === audio) this.audio = null;
      onEnd?.();
    };
    audio.onended = done;
    audio.onerror = () => {
      console.log("[VOICE:tts] audio playback error");
      done();
    };
    console.log(`[VOICE:tts] playing ${bytes.length}b ${mime}`);
    void audio.play().catch((e) => {
      console.log("[VOICE:tts] play() rejected:", e?.message);
      done();
    });
  }

  cancel(): void {
    console.log("[VOICE:tts] cancel");
    window.speechSynthesis.cancel();
    if (this.audio) {
      this.audio.onended = null;
      this.audio.pause();
      this.audio = null;
    }
  }
}
