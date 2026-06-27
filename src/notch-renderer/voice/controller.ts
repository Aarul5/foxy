const log = (...a: unknown[]) => console.log("[VOICE:ctl]", ...a);

export type VoiceState =
  "idle" | "loading" | "listening" | "transcribing" | "thinking" | "speaking";

export interface VoiceControllerDeps {
  stt: {
    start: (cb: {
      onReady: () => void;
      onSpeechStart: () => void;
      onTranscribing: () => void;
      onTranscript: (text: string) => void;
      onError: (e: unknown) => void;
    }) => Promise<void>;
    stop: () => void;
  };
  tts: { speak: (text: string) => void; cancel: () => void };
  send: (text: string) => void; // → VOICE_UTTERANCE
  setState: (state: VoiceState) => void; // → UI / VOICE_STATE
}

/** Renderer push-to-talk state machine. DOM-free (stt/tts injected) → testable.
 *  States surface to the mascot status: loading → listening → transcribing →
 *  thinking → speaking → idle. */
export class VoiceController {
  private state: VoiceState = "idle";
  constructor(private readonly deps: VoiceControllerDeps) {}

  getState(): VoiceState {
    return this.state;
  }
  private set(s: VoiceState): void {
    log("state:", this.state, "→", s);
    this.state = s;
    this.deps.setState(s);
  }

  /** Tap: idle → start listening; anything else → cancel + idle. */
  toggle(): void {
    if (this.state === "idle") {
      log("toggle → starting");
      this.set("loading"); // mic + model warming up
      void this.deps.stt.start({
        onReady: () => {
          if (this.state === "loading") this.set("listening");
        },
        onSpeechStart: () => {},
        onTranscribing: () => {
          if (this.state === "listening") this.set("transcribing");
        },
        onTranscript: (text) => {
          if (this.state === "idle") {
            log("transcript arrived after cancel — ignoring");
            return;
          }
          this.deps.stt.stop();
          this.set("thinking");
          log("→ sending to core:", text);
          this.deps.send(text);
        },
        onError: (e) => {
          log("stt error → idle:", e);
          this.deps.stt.stop();
          this.set("idle");
        },
      });
    } else {
      log("toggle → cancel (was", this.state + ")");
      this.deps.stt.stop();
      this.deps.tts.cancel();
      // If the brain is running in main, abort it — the renderer isn't
      // listening during "thinking", so send the spoken "stop" intent the core
      // router already handles (→ brain.abort()).
      if (this.state === "thinking") this.deps.send("stop");
      this.set("idle");
    }
  }

  /** The core's reply arrived → speak it. Ignore a reply that lands after the
   *  user already cancelled the turn (state back to idle). */
  onSpeak(text: string): void {
    if (this.state === "idle") {
      log("reply arrived after cancel — not speaking");
      return;
    }
    log("speaking reply");
    this.set("speaking");
    this.deps.tts.speak(text);
  }
  /** TTS finished (renderer wires this to the utterance 'end' event). */
  onSpeakDone(): void {
    if (this.state === "speaking") this.set("idle");
  }
  /** Barge-in from the core. */
  onStopSpeaking(): void {
    log("barge-in from core");
    this.deps.tts.cancel();
    this.set("idle");
  }
}
