# Voice Streaming Design — "Foxy speaks while it thinks"

- **Date:** 2026-07-02
- **Status:** Implemented (plan: `docs/specs/plans/2026-07-02-voice-streaming.md`; commits a569ee5…c84de59)
- **Branch:** `foxy-connector`
- **Owner ask:** "more realistic and low latency … a buddy always there to talk"

## 1. Problem

The voice pipeline is strictly serial: record → whisper STT → `claude -p`
(**full reply awaited**, `--output-format json`) → Kokoro (**full utterance
synthesized**) → playback. Measured effect: first sound at **~8–13s warm**,
**~15–25s on the first turn** (whisper worker + Kokoro model both lazy-load).
The user hears dead silence while the brain works.

## 2. Goal / non-goals

**Goal:** first audible response in **<3s warm** on brain turns; no first-turn
model-load penalty; the reply continues speaking while the brain is still
producing text and running MCP tools.

**Non-goals (later phases):** VAD auto-endpoint, wake word, persistent memory,
auto-start at login, one-turn write confirms. No change to fast-path intents,
permission flow, meeting-prep generation, or the Foxy MCP server.

## 3. Verified enablers (probed live 2026-07-02)

- `claude` CLI **2.1.197**: `-p --output-format stream-json
--include-partial-messages` works but **requires `--verbose`**. Emits NDJSON:
  text arrives as `{"type":"stream_event","event":{"type":"content_block_delta",
"delta":{"type":"text_delta","text":"…"}}}`; thinking arrives separately as
  `thinking_delta` (must be ignored); sub-agent/tool content carries
  `parent_tool_use_id != null` (must be ignored); the final
  `{"type":"result","result","session_id",…}` envelope is **unchanged** from
  batch mode, so session resume and the Testing tab keep working.
- `kokoro-js` **1.2.1**: `tts.stream(TextSplitterStream)` — push text tokens
  in as they arrive, receive per-sentence `{text, phonemes, audio}` chunks from
  an AsyncGenerator.

## 4. Design

### 4.1 Turn flow (after)

```
tap → record → tap
  → whisper (PRE-WARMED at startup)                      ~0.5s
  → router: fast-path intents unchanged
  → converse: brain.askStream(text, {model, sessionId, allowWrites}, onDelta)
       claude -p --output-format stream-json --include-partial-messages --verbose
  → SpeechPipeline (main, new):
       text deltas → per-message head-gate ([tone:x] / [CONFIRM])
                   → TextSplitterStream → kokoro.stream()
                   → per-sentence WAV chunk → renderer queue
  → renderer queue player: plays chunks in order; speaking → idle on final
```

Foxy **speaks all streamed assistant text** — including the natural pre-tool
line ("Let me check your calendar…") — not just the final result. Thinking and
tool-nested text are never spoken.

### 4.2 Smart ack

On each brain (converse) turn: arm a **1.2s** timer when the spawn starts. If
no real audio chunk has been queued when it fires, queue one of ~4
**pre-synthesized ack WAVs** ("Mm, let me see.", "One sec.", "Checking.",
"On it.") — synthesized once at startup after Kokoro warm-up, cached in memory,
rotated per use. The ack is an ordinary chunk in the same per-turn queue, so
ordering, barge-in and cancel need no special casing. If the first real chunk
arrives before the timer fires, no ack plays.

### 4.3 Streaming brain (`brain.ts`)

- New `askStream(text, opts, onDelta: (t: string, msgIndex: number) => void)`:
  spawns with `--output-format stream-json --include-partial-messages
--verbose`; line-buffers stdout; per line: parse JSON, forward
  `text_delta` text when `parent_tool_use_id === null`; bump `msgIndex` on each
  top-level `assistant`/`message_start` boundary (head-gate resets per
  message); resolve with the final `result` envelope `{text, sessionId}`.
- Existing batch `ask()` **stays** and is the fallback.
- Spawn env adds `MAX_THINKING_TOKENS=0` (cuts time-to-first-word; verify
  during build — harmless if unsupported).
- `abort()` unchanged (kills child); streaming loop also stops on kill.

### 4.4 SpeechPipeline (main, new module `speech-pipeline.ts`)

Owns one **turn**: `{turnId, tone, speedBase}`.

- **Head-gate** (per assistant message): buffer up to the first ~24 chars;
  strip a leading `[tone:x]` (sets the turn's speed nudge via existing
  `parseTone` mapping); if the head starts with `[CONFIRM]`, mark the message
  **confirm** — its text is buffered whole, never fed to TTS; on stream end the
  buffered proposal enters the existing `pendingConfirm` flow (spoken by the
  current one-shot path).
- Feeds gated text into a `TextSplitterStream`; consumes
  `kokoro.stream(splitter, {voice, speed})`; per sentence chunk: encode WAV
  (existing encoder), send `VOICE_PLAY_AUDIO {bytes, mime, turnId, seq,
final:false, outOfBand}`.
- On brain resolve: `splitter.close()`, drain generator, then send a dedicated
  **zero-length final marker** (`final:true`, no audio) — the last sentence
  chunk can't be flagged because the pipeline only knows it was last after the
  generator ends.
- **Abort**: monotonic `turnId`; abort closes the splitter, breaks the
  generator loop, sends `VOICE_STOP_SPEAKING`.
- **Text-drive turns** (`VOICE_TEXT_QUERY`, Testing tab): run this same
  pipeline with `outOfBand: true` when `speak` is on; the IPC handler still
  returns the full `result` text for the panel display.

### 4.5 Renderer queue player (`tts.ts`)

`playChunk({bytes, mime, turnId, seq, final})`: maintains a per-turn FIFO of
Audio elements; new `turnId` clears the previous queue; plays sequentially
(natural sentence pauses mask element swaps — no WebAudio gapless work in this
phase); `onEnd` (→ controller `onSpeakDone`) fires only after the `final`
chunk finishes. `VOICE_STOP_SPEAKING` clears the queue (existing `cancel()`).
Controller semantics unchanged: first chunk → `speaking` (idempotent),
`onSpeakDone` → `idle`; the `outOfBand` guard from `b02a588` is preserved
per chunk. One-shot speech (prep alerts, fallback, confirm proposals) is just
a single `final:true` chunk through the same player.

### 4.6 Pre-warm (startup, only when `voiceEnabled`)

1. Whisper: new `warmup()` on `NativeWhisper` — spawn worker + wait READY +
   transcribe ~0.3s of silence (forces model load). Fire-and-forget.
2. Kokoro: existing `warmupLocalTts()`.
3. After Kokoro is warm: synthesize + cache the ack WAVs.

### 4.7 Fallbacks

| Failure                                                  | Behavior                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------- |
| stream spawn/parse error or non-zero exit with no result | one retry via batch `ask()` (today's path)                  |
| Kokoro synth fails mid-turn                              | accumulate remaining text → `VOICE_SPEAK` (speechSynthesis) |
| both fail                                                | spoken error phrase (existing)                              |

### 4.8 Touched files

`src/main/agent/voice/brain.ts` (askStream) · `src/main/agent/voice/speech-pipeline.ts` (new) ·
`src/main/agent/voice/local-kokoro.ts` (stream API export, ack cache) ·
`src/main/agent/voice/whisper/native-whisper.ts` (warmup) ·
`src/main/agent/voice/voice-session.ts` (converse → askStream; confirm buffer source) ·
`src/main/main.ts` (wiring, pre-warm, smart ack, VOICE_TEXT_QUERY streaming) ·
`src/shared/ipc-channels.ts` (payload extension only) · `src/preload.ts` (chunk fields) ·
`src/notch-renderer/voice/tts.ts` + `controller.ts` + `notch.tsx` (queue player) ·
`tests/voice/` (new: fixture + harnesses).

## 5. Verification plan

1. **Parser harness** (`tests/voice/`): feed the **recorded NDJSON fixture from
   the live probe** through the stream parser → assert delta sequence, thinking
   filtered, tone stripped + captured, `[CONFIRM]` message suppressed +
   buffered, result envelope intact. Run via node (esbuild→CJS, repo pattern).
2. **Queue player harness**: chunk ordering, stale-turn discard, final→onEnd,
   stop clears queue, out-of-band guard preserved.
3. **Live smoke**: voice turn + Testing-tab turn with timing logs
   (`t0 spawn → first chunk queued`); target <3s warm; confirm ack plays only
   on slow turns.
4. **Ear test** (owner): sentence-gap quality, ack naturalness, barge-in.

## 6. Assumptions & Unknowns

**Checkpoint results (2026-07-02, implementation day):**

- Kokoro stream chunk shape: **confirmed** against the real bundled model —
  word-by-word feed → per-sentence `{text, audio:{audio: Float32Array,
sampling_rate}}`; model load 1.5s, 2 sentences in 1.9s (probe 9/9).
- `MAX_THINKING_TOKENS=0`: **confirmed honored** — live smoke saw 0
  thinking_delta lines.
- Tone gating over a live stream: **confirmed** — `[tone:warm]` captured +
  stripped, spoken text clean.
- Live first-delta: 3.1s on an idle account (morning probe) but **18–22s under
  today's heavy subagent load** (API queueing) — the smart ack (1.2s) covers
  the gap either way. Re-measure in normal use.
- Abort semantics: original `child.kill()` did NOT stop the claude process
  tree on Windows (shell:true wrapper) — fixed in 269ba24 with taskkill /T +
  aborted-turn rejection; regression harness `brain-abort` covers it.
- Chunked tag whitespace: `[tone:x]` split across deltas leaked a leading
  space — fixed in 1d882ba (HeadGate stripNext).
- Kokoro inter-sentence gap quality + in-app end-to-end: **pending the
  owner's ear test** (`npm run dev`, voice turn + Testing tab).

- **Kokoro inter-sentence gap**: assumed natural; if choppy, merge short
  sentences before synth (checkpoint: ear test).
- **Stream shape under MCP tool turns**: probe used a plain turn; the
  `parent_tool_use_id === null` filter is designed from the observed field.
  Checkpoint: first live tool turn — log unexpected event types.
- **`MAX_THINKING_TOKENS=0`**: assumed honored via env; verify by comparing
  thinking deltas present/absent. Harmless if ignored.
- **Ack double-talk**: if the first real chunk lands while the ack is playing,
  it queues behind it (accepted; ack phrases are <1s).
- **CPU contention**: Kokoro synth (CPU) overlaps claude turn (network) —
  assumed fine; whisper is idle during synthesis.
- **Audio element gaps**: assumed inaudible at sentence boundaries; WebAudio
  scheduling is the fallback plan if not.

## 7. Out of scope (recorded for later phases)

Phase 2: VAD auto-endpoint, wake word. Phase 3: auto-start, unlock greeting,
morning digest. Phase 4: persistent memory/persona. Phase 5: one-turn writes,
task extraction.
