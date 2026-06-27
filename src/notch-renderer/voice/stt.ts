import { MicVAD } from "@ricky0123/vad-web";
import { pipeline, env } from "@huggingface/transformers";

// Renderer-console logging so the voice flow is visible in DevTools.
const log = (...a: unknown[]) => console.log("[VOICE:stt]", ...a);

// First-run download + cache from the HF CDN (audio never leaves the machine —
// only model weights download, once). A bundled local model is a follow-up.
env.allowRemoteModels = true;

type Transcriber = (audio: Float32Array) => Promise<string>;

/** Build the Whisper transcriber. "Xenova/whisper-base.en" = English; swap to
 *  "Xenova/whisper-base" for multilingual (e.g. Tamil) input. */
async function buildTranscriber(): Promise<Transcriber> {
  log("loading Whisper model (first use downloads it from the HF CDN)…");
  const asr: any = await pipeline(
    "automatic-speech-recognition",
    "Xenova/whisper-base.en",
  );
  log("Whisper model ready");
  return async (audio: Float32Array) => {
    const out: any = await asr(audio);
    return (Array.isArray(out) ? out[0]?.text : out?.text) ?? "";
  };
}

export interface SttCallbacks {
  /** Mic is live + VAD running — safe to speak. */
  onReady: () => void;
  onSpeechStart: () => void;
  /** Speech ended; Whisper is running. */
  onTranscribing: () => void;
  onTranscript: (text: string) => void;
  onError: (e: unknown) => void;
}

/** Push-to-talk capture: start() opens the mic + VAD immediately and loads the
 *  Whisper model IN PARALLEL (so the mic isn't blocked by the first-run model
 *  download). On speech-end it transcribes and emits the text. */
export class Stt {
  private vad: MicVAD | null = null;
  private transcriber: Transcriber | null = null;
  private transcriberPromise: Promise<Transcriber> | null = null;

  async start(cb: SttCallbacks): Promise<void> {
    try {
      // Kick the model load off in parallel — do NOT await it before the mic.
      if (!this.transcriber && !this.transcriberPromise) {
        this.transcriberPromise = buildTranscriber().then(
          (t) => (this.transcriber = t),
        );
      }
      log("starting mic + VAD…");
      this.vad = await MicVAD.new({
        onSpeechStart: () => {
          log("speech start");
          cb.onSpeechStart();
        },
        onSpeechEnd: async (audio: Float32Array) => {
          log(`speech end (${audio.length} samples) — transcribing`);
          cb.onTranscribing();
          try {
            const t = this.transcriber ?? (await this.transcriberPromise!);
            const text = (await t(audio)).trim();
            log("transcript:", JSON.stringify(text));
            if (text) cb.onTranscript(text);
            else cb.onError(new Error("empty transcript — nothing heard"));
          } catch (e) {
            log("transcribe error:", e);
            cb.onError(e);
          }
        },
      });
      this.vad.start();
      log("mic live — listening");
      cb.onReady();
    } catch (e) {
      log("start error (mic permission? VAD assets?):", e);
      cb.onError(e);
    }
  }

  stop(): void {
    // destroy() (not pause()) releases the underlying getUserMedia MediaStream
    // + audio context — pause() leaves the mic open, which leaks across the
    // notch window's frequent recreates and pins the OS mic indicator on.
    log("stop (releasing mic)");
    void this.vad?.destroy();
    this.vad = null;
  }
}
