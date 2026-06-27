// vad-web ships CJS; under Vite it's excluded from pre-bundling (so ORT's wasm
// .mjs isn't rewritten into .vite/deps → 404). A namespace import resolves the
// MicVAD export robustly whether Vite presents it as CJS-default or ESM-named.
import * as vadWebNs from "@ricky0123/vad-web";
import { pipeline, env } from "@huggingface/transformers";

const vadWeb: any = (vadWebNs as any).default ?? vadWebNs;
const MicVAD: any = vadWeb.MicVAD;

// Renderer-console logging so the voice flow is visible in DevTools.
const log = (...a: unknown[]) => console.log("[VOICE:stt]", ...a);

// First-run download + cache from the HF CDN (audio never leaves the machine —
// only model weights download, once). A bundled local model is a follow-up.
env.allowRemoteModels = true;
// onnxruntime-web wasm is served locally from /ort (vite static-copy), shared
// by both Whisper and the VAD — avoids the .vite/deps 404.
(env.backends as any).onnx.wasm.wasmPaths = "/ort/";

type Transcriber = (audio: Float32Array) => Promise<string>;

/** Build the Whisper transcriber. device:"wasm" + dtype:"fp32" avoids the
 *  WebGPU quantized-model bug (transformers.js #1707). "Xenova/whisper-base.en"
 *  = English; swap to "Xenova/whisper-base" for multilingual (e.g. Tamil). */
async function buildTranscriber(): Promise<Transcriber> {
  log("loading Whisper model (first use downloads it; fp32 base ~290MB)…");
  const asr: any = await pipeline(
    "automatic-speech-recognition",
    "Xenova/whisper-base.en",
    { device: "wasm", dtype: "fp32" } as any,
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
  private vad: any = null;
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
        // Local assets (vite static-copy): worklet + silero model from /vad,
        // ORT wasm from /ort. Trailing slashes required (string concat).
        baseAssetPath: "/vad/",
        onnxWASMBasePath: "/ort/",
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
