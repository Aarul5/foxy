export type VoiceState = "idle" | "listening" | "thinking" | "speaking";

export interface VoiceControllerDeps {
  stt: {
    start: (cb: {
      onSpeechStart: () => void;
      onTranscript: (text: string) => void;
      onError: (e: unknown) => void;
    }) => Promise<void>;
    stop: () => void;
  };
  tts: { speak: (text: string) => void; cancel: () => void };
  send: (text: string) => void; // → VOICE_UTTERANCE
  setState: (state: VoiceState) => void; // → UI / VOICE_STATE
}

/** Renderer push-to-talk state machine. DOM-free (stt/tts injected) → testable. */
export class VoiceController {
  private state: VoiceState = "idle";
  constructor(private readonly deps: VoiceControllerDeps) {}

  getState(): VoiceState {
    return this.state;
  }
  private set(s: VoiceState): void {
    this.state = s;
    this.deps.setState(s);
  }

  /** Tap: idle → start listening; anything else → cancel + idle. */
  toggle(): void {
    if (this.state === "idle") {
      this.set("listening");
      void this.deps.stt.start({
        onSpeechStart: () => {},
        onTranscript: (text) => {
          this.deps.stt.stop();
          this.set("thinking");
          this.deps.send(text);
        },
        onError: () => {
          this.deps.stt.stop();
          this.set("idle");
        },
      });
    } else {
      this.deps.stt.stop();
      this.deps.tts.cancel();
      // If a turn is in flight (the brain is running in main), abort it. The
      // renderer isn't listening during "thinking", so send the spoken "stop"
      // intent the core router already handles (→ brain.abort()).
      if (this.state === "thinking") this.deps.send("stop");
      this.set("idle");
    }
  }

  /** The core's reply arrived → speak it. Ignore a reply that lands after the
   *  user already cancelled the turn (state back to idle). */
  onSpeak(text: string): void {
    if (this.state === "idle") return;
    this.set("speaking");
    this.deps.tts.speak(text);
  }
  /** TTS finished (renderer wires this to the utterance 'end' event). */
  onSpeakDone(): void {
    if (this.state === "speaking") this.set("idle");
  }
  /** Barge-in from the core. */
  onStopSpeaking(): void {
    this.deps.tts.cancel();
    this.set("idle");
  }
}
