import { toSpeakable } from "./markdown";

/** Local Windows TTS via the Web Speech API. Strips markdown first; cancel()
 *  is barge-in. Voice selection prefers the OS default voice (callers/Plan-3
 *  tuning can refine to match the reply language). */
export class Tts {
  private picked: SpeechSynthesisVoice | null = null;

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
    if (onEnd) u.onend = () => onEnd();
    window.speechSynthesis.speak(u);
  }

  cancel(): void {
    window.speechSynthesis.cancel();
  }
}
