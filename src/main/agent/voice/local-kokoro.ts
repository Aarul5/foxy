import { app } from "electron";
import * as path from "path";
import { toSpeakable } from "../../../shared/speakable";

const log = (...a: unknown[]) => console.log("[VOICE:local-tts]", ...a);

// Minimal shape of the bits of kokoro-js we use (its types don't resolve under
// the CommonJS moduleResolution; the runtime ESM import() is unaffected).
interface KokoroLike {
  generate(
    text: string,
    opts: { voice: string; speed?: number },
  ): Promise<{ audio: Float32Array; sampling_rate: number }>;
  stream(
    splitter: unknown,
    opts: { voice: string; speed?: number },
  ): AsyncGenerator<{
    text: string;
    audio: { audio: Float32Array; sampling_rate: number };
  }>;
}

export const DEFAULT_VOICE = "af_bella";

// kokoro-js and @huggingface/transformers are ESM-only. main is compiled to
// CommonJS, so a plain import() would be down-levelled to require() and fail.
// This indirection keeps a real runtime import() that loads the ESM module.
// SECURITY: the function body is a fixed string literal (no interpolation) and
// is only ever called with the constant specifiers below — no injection surface.
const esmImport = new Function("s", "return import(s)") as (
  s: string,
) => Promise<any>;

/** Where the bundled fp32 model lives: app resources when packaged, repo
 *  resources/ in dev. The model id below resolves under this path. */
function modelRoot(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "kokoro-model")
    : path.join(app.getAppPath(), "resources", "kokoro-model");
}

let ttsPromise: Promise<KokoroLike> | null = null;

/** Load the model once and keep it warm. Network is hard-disabled so it can
 *  only ever read the bundled files (works offline on any machine). */
async function getTts(): Promise<KokoroLike> {
  if (ttsPromise) return ttsPromise;
  ttsPromise = (async () => {
    const { env } = await esmImport("@huggingface/transformers");
    env.allowRemoteModels = false; // never reach out to HuggingFace at runtime
    env.allowLocalModels = true;
    env.localModelPath = modelRoot();

    const { KokoroTTS } = await esmImport("kokoro-js");
    const t0 = Date.now();
    const tts = await KokoroTTS.from_pretrained(
      "onnx-community/Kokoro-82M-v1.0-ONNX",
      { dtype: "fp32", device: "cpu" },
    );
    log(`model ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return tts as KokoroLike;
  })();
  // Let a failed load be retried on the next call rather than caching the error.
  ttsPromise.catch(() => {
    ttsPromise = null;
  });
  return ttsPromise;
}

/** Kick off model loading early so the first spoken reply isn't blocked on it. */
export function warmupLocalTts(): void {
  getTts().catch((e) => log("warmup failed:", String(e)));
}

/** Awaitable lifecycle hook used by the supervised provider registry. */
export async function prepareLocalTts(): Promise<void> {
  await getTts();
}

/** Synthesize text → 16-bit PCM WAV bytes (played from memory in the renderer,
 *  never written to disk). Markdown is stripped first so list markers and
 *  emphasis aren't read aloud. */
export async function synthesizeLocal(
  text: string,
  voice: string = DEFAULT_VOICE,
  speed = 1.1,
): Promise<{ audio: Buffer; mime: string }> {
  const clean = toSpeakable(text);
  if (!clean) throw new Error("nothing speakable after markdown strip");
  const tts = await getTts();
  const t0 = Date.now();
  const result = await tts.generate(clean, { voice, speed });
  const wav = encodeWav(result.audio, result.sampling_rate);
  log(
    `synthesized ${wav.length}b in ${Date.now() - t0}ms (voice=${voice}, speed=${speed})`,
  );
  return { audio: wav, mime: "audio/wav" };
}

/** Minimal mono 16-bit PCM WAV encoder — avoids depending on RawAudio internals. */
function encodeWav(samples: Float32Array, sampleRate: number): Buffer {
  const frames = samples.length;
  const buf = Buffer.alloc(44 + frames * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + frames * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(frames * 2, 40);
  let off = 44;
  for (let i = 0; i < frames; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE((s < 0 ? s * 0x8000 : s * 0x7fff) | 0, off);
    off += 2;
  }
  return buf;
}

export interface SpeechStream {
  /** Push streamed text (any granularity; kokoro splits sentences itself). */
  push(text: string): void;
  /** No more text — remaining sentences flush, then onDone fires. */
  close(): void;
  /** Barge-in: stop synthesizing; pending sentences are dropped. */
  abort(): void;
}

/** Streaming synthesis: text goes in as it arrives, per-sentence WAV buffers
 *  come out via onWav. onDone fires after the last sentence (or on abort). */
export function createSpeechStream(
  voice: string,
  speed: number,
  onWav: (wav: Buffer) => void,
  onDone: () => void,
  onError: (e: unknown) => void,
): SpeechStream {
  let aborted = false;
  const splitterP: Promise<any> = (async () => {
    const { TextSplitterStream } = await esmImport("kokoro-js");
    const tts = await getTts();
    const splitter = new TextSplitterStream();
    void (async () => {
      try {
        for await (const chunk of tts.stream(splitter, { voice, speed })) {
          if (aborted) break;
          onWav(encodeWav(chunk.audio.audio, chunk.audio.sampling_rate));
        }
      } catch (e) {
        if (!aborted) onError(e);
      } finally {
        onDone();
      }
    })();
    return splitter;
  })();
  splitterP.catch((e) => {
    onError(e); // model failed to load — surface once
    onDone();
  });
  return {
    push: (t) =>
      void splitterP
        .then((s) => {
          if (!aborted && t) s.push(t);
        })
        .catch(() => {}),
    close: () => void splitterP.then((s) => s.close()).catch(() => {}),
    abort: () => {
      aborted = true;
      void splitterP
        .then((s) => {
          try {
            s.close();
          } catch {
            /* already closed */
          }
        })
        .catch(() => {});
    },
  };
}
