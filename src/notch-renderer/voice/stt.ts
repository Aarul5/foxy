import { MicVAD } from "@ricky0123/vad-web";
import { pipeline, env } from "@huggingface/transformers";

// First-run download + cache from the HF CDN (audio never leaves the machine —
// only model weights download, once). A bundled local model is a follow-up.
env.allowRemoteModels = true;

type Transcriber = (audio: Float32Array) => Promise<string>;

/** Lazily build the Whisper transcriber. "Xenova/whisper-base.en" = English;
 *  swap to "Xenova/whisper-base" for multilingual (e.g. Tamil) input. */
async function buildTranscriber(): Promise<Transcriber> {
  const asr: any = await pipeline(
    "automatic-speech-recognition",
    "Xenova/whisper-base.en",
  );
  return async (audio: Float32Array) => {
    const out: any = await asr(audio);
    return (Array.isArray(out) ? out[0]?.text : out?.text) ?? "";
  };
}

export interface SttCallbacks {
  onSpeechStart: () => void;
  onTranscript: (text: string) => void;
  onError: (e: unknown) => void;
}

/** Push-to-talk capture: start() opens mic + VAD; on speech-end it transcribes
 *  and emits the text. stop() tears down the mic. */
export class Stt {
  private vad: MicVAD | null = null;
  private transcriber: Transcriber | null = null;

  async start(cb: SttCallbacks): Promise<void> {
    try {
      this.transcriber = this.transcriber ?? (await buildTranscriber());
      this.vad = await MicVAD.new({
        onSpeechStart: () => cb.onSpeechStart(),
        onSpeechEnd: async (audio: Float32Array) => {
          try {
            const text = (await this.transcriber!(audio)).trim();
            if (text) cb.onTranscript(text);
          } catch (e) {
            cb.onError(e);
          }
        },
      });
      await this.vad.start();
    } catch (e) {
      cb.onError(e);
    }
  }

  stop(): void {
    // destroy() (not pause()) releases the underlying getUserMedia MediaStream
    // + audio context — pause() leaves the mic open, which leaks across the
    // notch window's frequent recreates and pins the OS mic indicator on.
    void this.vad?.destroy();
    this.vad = null;
  }
}
