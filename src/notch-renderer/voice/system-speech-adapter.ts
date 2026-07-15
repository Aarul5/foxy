import { toSpeakable } from "./markdown";

export const SYSTEM_SPEECH_PROVIDER_ID = "system-speech-degraded";

export const SYSTEM_SPEECH_CAPABILITIES = Object.freeze({
  id: SYSTEM_SPEECH_PROVIDER_ID,
  kind: "tts" as const,
  locality: "local" as const,
  streaming: false,
  cancellable: true,
  frameObservability: "none" as const,
  cancellationAcknowledged: false,
  fullDuplexEligible: false,
});

interface SpeechSynthesisPort {
  cancel(): void;
  speak(utterance: SpeechSynthesisUtterance): void;
  getVoices(): SpeechSynthesisVoice[];
  addEventListener(
    type: "voiceschanged",
    listener: () => void,
    options?: AddEventListenerOptions,
  ): void;
}

export interface SystemSpeechDependencies {
  synthesis: SpeechSynthesisPort;
  createUtterance: (text: string) => SpeechSynthesisUtterance;
  log?: (...values: unknown[]) => void;
}

function browserDependencies(): SystemSpeechDependencies {
  return {
    synthesis: window.speechSynthesis,
    createUtterance: (text) => new SpeechSynthesisUtterance(text),
    log: (...values) => console.log(...values),
  };
}

/**
 * Degraded command adapter for OS/browser speech synthesis. It intentionally
 * does not implement StreamingTts: the browser exposes neither audio frames
 * nor reliable cancellation acknowledgement, so it is never duplex-eligible.
 */
export class SystemSpeechTtsAdapter {
  readonly capabilities = SYSTEM_SPEECH_CAPABILITIES;
  private picked: SpeechSynthesisVoice | null = null;

  constructor(
    private readonly deps: SystemSpeechDependencies = browserDependencies(),
  ) {
    this.deps.synthesis.addEventListener(
      "voiceschanged",
      () => {
        this.picked = this.picked ?? this.pickVoice();
      },
      { once: true },
    );
  }

  speak(text: string, onEnd?: () => void): void {
    const clean = toSpeakable(text);
    if (!clean) return;
    this.deps.synthesis.cancel();
    const utterance = this.deps.createUtterance(clean);
    this.picked = this.picked ?? this.pickVoice();
    if (this.picked) utterance.voice = this.picked;
    utterance.onerror = (event) =>
      this.deps.log?.("[VOICE:tts] system error", event.error);
    if (onEnd) utterance.onend = () => onEnd();
    this.deps.log?.(
      `[VOICE:tts] system speaking (voice=${this.picked?.name ?? "default"}, lang=${this.picked?.lang ?? "?"})`,
    );
    this.deps.synthesis.speak(utterance);
  }

  cancel(): void {
    this.deps.synthesis.cancel();
  }

  private pickVoice(): SpeechSynthesisVoice | null {
    const voices = this.deps.synthesis.getVoices();
    if (!voices.length) return null;
    return voices.find((voice) => voice.default) ?? voices[0];
  }
}
