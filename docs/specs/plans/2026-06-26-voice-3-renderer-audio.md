# Voice Agent — Plan 3: Renderer audio (mic + VAD + Whisper STT + TTS)

> **For agentic workers:** REQUIRED SUB-SKILL: use `drdr-engineering:subagent-driven-development` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Close the push-to-talk loop in the renderer: tap → capture mic → VAD auto-stop → Whisper (WASM) transcribe → send `VOICE_UTTERANCE` to the Plan-2 core; and speak the core's `VOICE_SPEAK` replies via local TTS (markdown-stripped), with barge-in. Mascot shows listening/thinking/speaking.
**Architecture:** All on-device in the notch renderer (Vite). `@ricky0123/vad-web` (Silero) owns capture + auto-stop and hands 16 kHz Float32 to `@huggingface/transformers` Whisper. TTS is `speechSynthesis`. A `VoiceController` ties capture↔STT↔IPC↔TTS to a small state machine. Triggered by the `voiceHotkey` (main global-shortcut → `VOICE_TOGGLE`) or a mascot click.
**Tech Stack:** Vite + React renderer, `@huggingface/transformers@4.2.0` (Whisper, WASM/ONNX — no native build), `@ricky0123/vad-web@0.0.30` (Silero VAD), Web Speech `speechSynthesis`. Plan-2 IPC (`VOICE_*`).
**Status:** ✅ COMPLETE — voice loop **live-verified end-to-end** (tap → record → native transcribe → claude+MCP grounded answer → spoken reply).

> **PIVOT (after live testing):** the original in-renderer WASM STT below (vad-web
>
> - Transformers.js + onnxruntime-web under Vite) failed three distinct
>   structural ways and was **abandoned**. STT now runs **natively in the main
>   process**: a persistent Python faster-whisper worker
>   (`agent/voice/whisper/`), fed 16 kHz PCM captured by a dependency-free
>   renderer `Recorder` (tap-to-toggle) over `VOICE_AUDIO`. The
>   markdown-strip/TTS/controller/IPC scaffolding from Tasks 1–6 was kept; the
>   `stt.ts`/vad-web/transformers parts were removed. See commits
>   `cdf8d72` (pivot) + `2a8c7ae` (matchStop fix). The sections below are the
>   superseded WASM design, kept for history.

Series: Plan 1 (done) → Plan 2 (done) → Plan 3 (this). Spec: [../2026-06-26-voice-agent-design.md](../2026-06-26-voice-agent-design.md).

**Live-validated already (Plan 2 e2e):** real `claude` → Foxy MCP → grounded answer + multi-turn. So once the renderer can produce a `VOICE_UTTERANCE` and voice a `VOICE_SPEAK`, the whole loop is closed.

**Findings folded in from the Plan-2 e2e:**

- The model returns markdown (`**`, lists) despite the prompt → **TTS must strip markdown** before speaking (Task 3, unit-tested).
- The reply language follows the user's claude config (came back in **Tamil**) → TTS voice selection must match the reply language; and Whisper `base.en` only transcribes ENGLISH input. Decide the input language (Task 6 checkpoint): keep `base.en` if the user speaks English to Foxy, else switch to multilingual `whisper-base`.

**Reality note:** mic/VAD/Whisper/TTS cannot be unit-tested headlessly. Pure helpers (markdown-strip, the controller state machine with injected fakes) are harness-tested; everything audio is **build-verified + a manual live test** (Task 8). Expect live tuning (VAD silence threshold, model size, voice).

---

## File structure

| File                                     | Create/Modify | Responsibility                                                                                                            |
| ---------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                           | Modify        | add `@huggingface/transformers@4.2.0`, `@ricky0123/vad-web@0.0.30`                                                        |
| `vite.notch.config.ts`                   | Modify        | exclude the two libs from pre-bundle; ensure ORT `.wasm` + Silero `.onnx` resolve                                         |
| `src/preload.ts`                         | Modify        | voice bridge: `voiceUtterance`, `onVoiceSpeak`, `onVoiceStopSpeaking`, `onVoiceToggle`, `onVoiceState`, `voiceSetEnabled` |
| `src/notch-renderer/voice/markdown.ts`   | Create        | pure `toSpeakable(md)` — strip markdown for TTS                                                                           |
| `src/notch-renderer/voice/tts.ts`        | Create        | `speak(text)` (strips md) + `cancel()` over `speechSynthesis`                                                             |
| `src/notch-renderer/voice/stt.ts`        | Create        | mic + VAD + Whisper pipeline → transcript                                                                                 |
| `src/notch-renderer/voice/controller.ts` | Create        | `VoiceController` state machine (injected deps)                                                                           |
| `src/notch-renderer/voice/index.ts`      | Create        | barrel                                                                                                                    |
| `src/notch-renderer/notch.tsx`           | Modify        | mount controller, toggle UX, mascot state, IPC subscriptions                                                              |
| `src/main/global-shortcuts.ts`           | Modify        | register `voiceHotkey` → `VOICE_TOGGLE` to renderer (when voiceEnabled)                                                   |

---

## Task 1 — Add deps + Vite asset wiring

**Files:** Modify `package.json`, `vite.notch.config.ts`. (Build-verified.)

- [ ] Confirm current versions (don't trust memory): `npm view @huggingface/transformers version` and `npm view @ricky0123/vad-web version`. Pin what they print (expected `4.2.0` / `0.0.30`).
- [ ] `npm install @huggingface/transformers@4.2.0 @ricky0123/vad-web@0.0.30`.
- [ ] In `vite.notch.config.ts`, add the two libs to `optimizeDeps.exclude` (they ship their own ORT/WASM workers; pre-bundling breaks worker/asset URLs):
  ```ts
  optimizeDeps: {
    force: false,
    include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
    exclude: ["@huggingface/transformers", "@ricky0123/vad-web"],
  },
  ```
- [ ] Build: `npm run build:mascot` → exit 0 (proves the config still builds with the deps installed; asset resolution is exercised live in Task 6/8).
- [ ] Commit `chore(voice): add transformers.js + vad-web for renderer audio`.

---

## Task 2 — Pure markdown→speakable stripper

**Files:** Create `src/notch-renderer/voice/markdown.ts`; Test `verify-voice-md.cjs`.

- [ ] RED — `verify-voice-md.cjs` (Node; pure, but it's a renderer file — compile via the renderer tsc or test the logic by copying? Use a standalone tsc compile): simplest is to make `markdown.ts` dependency-free and test the compiled output. Since the renderer isn't emitted as CJS, test by transpiling inline:
  ```js
  // Compile the single file to CJS for testing (no DOM deps in markdown.ts).
  const { execSync } = require("child_process");
  execSync(
    "npx esbuild src/notch-renderer/voice/markdown.ts --bundle --platform=node --format=cjs --outfile=.tmp-md.cjs",
    { stdio: "inherit" },
  );
  const { toSpeakable } = require("./.tmp-md.cjs");
  let pass = true;
  const ck = (n, c) => {
    console.log((c ? "PASS" : "FAIL") + " — " + n);
    if (!c) pass = false;
  };
  ck(
    "strips bold",
    toSpeakable("You own the **deploy** update") ===
      "You own the deploy update",
  );
  ck(
    "strips bullets",
    toSpeakable("- one\n- two").includes("one") &&
      !toSpeakable("- one").includes("- "),
  );
  ck(
    "strips numbered list markers",
    !toSpeakable("1. India Standup\n2. Demo").match(/^\d\.\s/m),
  );
  ck(
    "strips headings + links",
    toSpeakable("# Title [x](http://y)").includes("Title") &&
      !toSpeakable("[x](http://y)").includes("http"),
  );
  ck(
    "collapses blank lines",
    toSpeakable("a\n\n\nb") === "a\nb" ||
      toSpeakable("a\n\n\nb").split("\n").filter(Boolean).length === 2,
  );
  require("fs").unlinkSync(".tmp-md.cjs");
  process.exit(pass ? 0 : 1);
  ```
- [ ] GREEN — `src/notch-renderer/voice/markdown.ts`:
  ````ts
  // Strip common markdown so speechSynthesis doesn't read "asterisk asterisk".
  // Conservative — keeps the words, drops the markers. Pure.
  export function toSpeakable(md: string): string {
    return md
      .replace(/```[\s\S]*?```/g, " ") // code fences
      .replace(/`([^`]+)`/g, "$1") // inline code
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ") // images
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1") // links → text
      .replace(/^\s{0,3}#{1,6}\s+/gm, "") // headings
      .replace(/(\*\*|__)(.*?)\1/g, "$2") // bold
      .replace(/(\*|_)(.*?)\1/g, "$2") // italics
      .replace(/^\s*[-*+]\s+/gm, "") // bullet markers
      .replace(/^\s*\d+\.\s+/gm, "") // numbered list markers
      .replace(/^\s*>\s?/gm, "") // blockquotes
      .replace(/[ \t]+/g, " ")
      .replace(/\n{2,}/g, "\n")
      .trim();
  }
  ````
- [ ] Run the harness → all PASS. `rm verify-voice-md.cjs`.
- [ ] Commit `feat(voice): markdown→speakable stripper for TTS`.

---

## Task 3 — TTS module

**Files:** Create `src/notch-renderer/voice/tts.ts`. (Build-verified; live in Task 8.)

- [ ] Create `tts.ts`:
  ```ts
  import { toSpeakable } from "./markdown";

  /** Local Windows TTS via the Web Speech API. Strips markdown first; cancel()
   *  is barge-in. Voice selection prefers a voice whose lang matches the text's
   *  script (best-effort) — falls back to the default voice. */
  export class Tts {
    private picked: SpeechSynthesisVoice | null = null;

    private pickVoice(): SpeechSynthesisVoice | null {
      const voices = window.speechSynthesis.getVoices();
      if (!voices.length) return null;
      // Prefer the OS default; callers can refine later.
      return voices.find((v) => v.default) ?? voices[0];
    }

    speak(text: string): void {
      const clean = toSpeakable(text);
      if (!clean) return;
      window.speechSynthesis.cancel(); // never overlap turns
      const u = new SpeechSynthesisUtterance(clean);
      this.picked = this.picked ?? this.pickVoice();
      if (this.picked) u.voice = this.picked;
      window.speechSynthesis.speak(u);
    }

    cancel(): void {
      window.speechSynthesis.cancel();
    }
  }
  ```
- [ ] `npm run build:mascot` → exit 0.
- [ ] Commit `feat(voice): local TTS (speechSynthesis, markdown-stripped, barge-in)`.

Note (Task 8 checkpoint): if replies are Tamil, confirm a Tamil `speechSynthesis` voice exists on the machine; if not, either install one or pin the voice/system-prompt language.

---

## Task 4 — STT module (mic + VAD + Whisper)

**Files:** Create `src/notch-renderer/voice/stt.ts`. (Build-verified; live in Task 6/8 — this is the asset-resolution risk area.)

- [ ] Create `stt.ts`:
  ```ts
  import { MicVAD } from "@ricky0123/vad-web";
  import { pipeline, env } from "@huggingface/transformers";

  // Use the cached/CDN model on first run (audio never leaves — only the model
  // weights download once). Switch to a bundled local model for fully-offline.
  env.allowRemoteModels = true;

  type Transcriber = (audio: Float32Array) => Promise<string>;

  /** Lazily build the Whisper transcriber (base.en = English; swap to
   *  "Xenova/whisper-base" for multilingual). */
  async function buildTranscriber(): Promise<Transcriber> {
    const asr = await pipeline(
      "automatic-speech-recognition",
      "Xenova/whisper-base.en",
    );
    return async (audio) => {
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
        this.vad.start();
      } catch (e) {
        cb.onError(e);
      }
    }

    stop(): void {
      this.vad?.pause();
      this.vad?.destroy?.();
      this.vad = null;
    }
  }
  ```
  (Confirm the installed `@ricky0123/vad-web` API surface before finalising: `node -e "console.log(Object.keys(require('@ricky0123/vad-web')))"` — adjust `MicVAD.new`/`pause`/`destroy` to the real exports. Likewise confirm the transformers pipeline output shape.)
- [ ] `npm run build:mascot` → exit 0 (proves the imports type-check + bundle; runtime asset loading is Task 6/8).
- [ ] Commit `feat(voice): STT — mic + Silero VAD + Whisper (WASM)`.

---

## Task 5 — VoiceController state machine + preload bridge

**Files:** Create `src/notch-renderer/voice/controller.ts` + `index.ts`; Modify `src/preload.ts`; Test `verify-voice-controller.cjs`.

- [ ] Preload — add to the `foxy` bridge in `src/preload.ts`:
  ```ts
  voiceUtterance: (text: string) => ipcRenderer.send(IPC.VOICE_UTTERANCE, text),
  voiceSetEnabled: (enabled: boolean) => ipcRenderer.send(IPC.VOICE_SET_ENABLED, enabled),
  onVoiceSpeak: (fn: (text: string) => void) => { const h = (_e: any, t: string) => fn(t); ipcRenderer.on(IPC.VOICE_SPEAK, h); return () => ipcRenderer.removeListener(IPC.VOICE_SPEAK, h); },
  onVoiceStopSpeaking: (fn: () => void) => { const h = () => fn(); ipcRenderer.on(IPC.VOICE_STOP_SPEAKING, h); return () => ipcRenderer.removeListener(IPC.VOICE_STOP_SPEAKING, h); },
  onVoiceToggle: (fn: () => void) => { const h = () => fn(); ipcRenderer.on(IPC.VOICE_TOGGLE, h); return () => ipcRenderer.removeListener(IPC.VOICE_TOGGLE, h); },
  ```
- [ ] RED — `verify-voice-controller.cjs` (esbuild-compile the controller with injected fakes for Stt/Tts/ipc; assert the state machine): toggle→listening starts Stt; transcript→sends utterance + thinking; onSpeak→tts.speak + idle; onStopSpeaking→tts.cancel; second toggle→stop. (Mirror the Task-2 esbuild-to-CJS trick; inject fakes so no DOM/mic is needed.)
- [ ] GREEN — `controller.ts`: a `VoiceController` taking injected `{ stt, tts, send, setState }`; methods `toggle()`, `onSpeak(text)`, `onStopSpeaking()`; tracks `idle|listening|thinking|speaking`; on transcript → `send(text)` + state `thinking`. Keep DOM-free (Stt/Tts injected) so it's testable. `index.ts` barrels `Stt`, `Tts`, `VoiceController`.
- [ ] Build (`build:mascot` + `build:preload`) exit 0; run harness → PASS; `rm` harness.
- [ ] Commit `feat(voice): VoiceController state machine + preload voice bridge`.

---

## Task 6 — Wire into notch.tsx + main hotkey

**Files:** Modify `src/notch-renderer/notch.tsx`, `src/main/global-shortcuts.ts`.

- [ ] `notch.tsx`: on mount (when `window.foxy` present), construct `new Stt()`, `new Tts()`, `new VoiceController({...})`. Subscribe: `onVoiceSpeak` → controller.onSpeak; `onVoiceStopSpeaking` → controller.onStopSpeaking; `onVoiceToggle` → controller.toggle. A mascot long-press/click (alongside the existing tap/drag handlers) also calls `controller.toggle()`. Reflect `VoiceController` state in a small mic indicator + mascot input (reuse `isWorking` for thinking, or add a renderer-only badge). Unsubscribe on cleanup.
- [ ] `main/global-shortcuts.ts`: when `voiceEnabled`, register `settingsManager.get("voiceHotkey")` (accelerator) → `notchWindow.safeSend(IPC.VOICE_TOGGLE, null)`. Unregister when disabled. (Mirror the existing permission-shortcut register/unregister pattern; guard against double-register.)
- [ ] CHECKPOINT (live): confirm the `@ricky0123/vad-web` + transformers assets actually load in the running renderer (the #1 risk). `npm run dev`, open the notch, toggle voice, watch the renderer console (piped to the audit log) for ORT/wasm 404s. Fix asset paths in `vite.notch.config.ts` if needed (e.g. copy ORT `.wasm` + Silero `.onnx` into `assets/` (publicDir), or set `env.backends.onnx.wasm.wasmPaths` / the VAD `baseAssetPath`). Decide model: `base.en` (English) vs `whisper-base` (multilingual — needed if you speak Tamil).
- [ ] `npm run build` → exit 0. Commit `feat(voice): wire renderer audio (capture/TTS) + voice hotkey`.

---

## Task 7 — Cross-task review

- [ ] Dispatch a fresh-eyes review across the renderer audio + the Plan-2 seam: barge-in correctness (does a new toggle while speaking cancel TTS AND abort the in-flight brain via the existing `VOICE_UTTERANCE`→core path?), mic teardown on stop (no leaked MediaStream), no audio/asset egress beyond the one-time model download, state-machine races, and that `voiceEnabled=false` fully silences capture + hotkey. Fix BLOCKERs/WARNINGs.

---

## Task 8 — Manual live test (the real loop)

- [ ] `npm run build && npm start`. Enable voice (settings `voiceEnabled` or a temporary toggle / `voiceSetEnabled`). Press the voice hotkey (or click the mascot), say "Do I have any meetings today?", and confirm: mascot → listening → thinking → speaking; a `VOICE_UTTERANCE` reaches the core; Foxy speaks the grounded answer. Try a follow-up ("what's the second one?") for multi-turn. Try "stop" mid-answer for barge-in.
- [ ] Tune: VAD silence sensitivity, Whisper model size/language, TTS voice. Record what worked.
- [ ] Update **Status** → `Complete`. Commit `docs(voice): plan 3 live-verified`.

---

## Self-review notes

- **Spec coverage:** §4.3 (renderer audio), §3 (trigger), §10 (mascot states + barge-in), §13 (bundled-model + multilingual deferred as a switch). Plan-2 core consumes the `VOICE_UTTERANCE`/emits `VOICE_SPEAK` already.
- **No placeholders:** real code for deps/markdown/tts/stt/preload; controller + wiring specified with concrete APIs (with explicit "confirm the installed API" checkpoints for the two third-party libs).
- **Versions validated:** `@huggingface/transformers@4.2.0`, `@ricky0123/vad-web@0.0.30` (npm, 2026-06). Task 1 re-confirms before install.

## Assumptions & checkpoints

- **WASM/ONNX asset resolution under Vite** is the #1 risk → explicit live checkpoint in Task 6 (watch for `.wasm`/`.onnx` 404s; fix via publicDir copy or wasmPaths/baseAssetPath).
- **Third-party API shapes** (`MicVAD.new/pause/destroy`, transformers `pipeline` output) → confirm against the installed versions in Tasks 4/5 before finalising.
- **Model + language**: `base.en` (English input) by default; switch to `whisper-base` (multilingual) if you speak Tamil to Foxy. TTS voice must match the reply language (Tamil voice availability is OS-dependent).
- **Offline-bundled model** (vs first-run CDN download) is a hardening follow-up; v1 downloads once + caches (audio still never leaves the machine).
- **Audio is not headlessly testable** → Tasks 4/6/8 are build-verified + manual live test; only the pure helpers (markdown, controller w/ fakes) are harness-gated.
