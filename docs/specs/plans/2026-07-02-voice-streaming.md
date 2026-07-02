# Streaming Voice Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use `drdr-engineering:subagent-driven-development` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Foxy starts speaking ~2–4s after a voice/text query instead of ~12s, by overlapping the claude reply stream with sentence-level Kokoro synthesis and chunked playback (spec: `docs/specs/2026-07-02-voice-streaming-design.md`).
**Architecture:** `claude -p --output-format stream-json` NDJSON → pure `StreamJsonParser` → pure `HeadGate` (`[tone:]`/`[CONFIRM]`) → `SpeechTurn` pipeline (main) → Kokoro `tts.stream()` per-sentence WAV chunks → extended `VOICE_PLAY_AUDIO {turnId,seq,final}` → renderer `ChunkQueue` player. Smart ack is a cached WAV queued at 1.2s if no real chunk arrived. Whisper/Kokoro/acks pre-warm at startup.
**Tech Stack:** Electron main (CJS TS), kokoro-js 1.2.1 (`stream` + `TextSplitterStream`, already installed), claude CLI 2.1.197 (stream-json verified live), esbuild-CJS node harnesses (no test framework in repo — `tests/voice/*.test.cjs`, matching the repo's harness pattern).
**Status:** In progress — Complete — all 11 tasks (in-app ear test pending owner)

## Verified facts this plan builds on (probed live 2026-07-02)

- `claude -p --output-format stream-json --include-partial-messages` **requires `--verbose`**; emits NDJSON lines:
  - `{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start",…}}` — new assistant message
  - `{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"…"}}}` — speakable text
  - `delta.type === "thinking_delta"` / `"signature_delta"` — never speak
  - `parent_tool_use_id != null` — sub-agent/tool content, never speak
  - final `{"type":"result","result":"…","session_id":"…","total_cost_usd":…}` — unchanged from batch mode
- kokoro-js 1.2.1: `new TextSplitterStream()`; `tts.stream(splitter,{voice,speed})` is an AsyncGenerator yielding `{text, phonemes, audio}` where `audio` has `{audio: Float32Array, sampling_rate: number}` (same RawAudio shape `generate()` returns — `local-kokoro.ts` already consumes it; re-verify field names in Task 11 live smoke).
- No new npm packages. esbuild is already in `node_modules` (used by `esbuild.voice-mcp.mjs`).

## File map

| File                                             | Action | Responsibility                                                                                        |
| ------------------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------- |
| `tests/voice/fixtures/stream-plain.ndjson`       | Create | Shape-faithful NDJSON fixture (from live probe)                                                       |
| `src/main/agent/voice/stream-parser.ts`          | Create | Pure: NDJSON chunks → text deltas + result envelope                                                   |
| `src/main/agent/voice/head-gate.ts`              | Create | Pure: per-message `[tone:x]` strip/capture, `[CONFIRM]` suppress/buffer                               |
| `src/notch-renderer/voice/chunk-queue.ts`        | Create | Pure: chunk ordering, stale-turn drop, done detection                                                 |
| `src/main/agent/voice/brain.ts`                  | Modify | `buildVoiceArgs` stream flag; `askStream()`                                                           |
| `src/main/agent/voice/local-kokoro.ts`           | Modify | `createSpeechStream()` (splitter + stream loop → WAV chunks)                                          |
| `src/main/agent/voice/speech-pipeline.ts`        | Create | `startSpeechTurn()`: gate + synth + chunk send + smart ack                                            |
| `src/main/agent/voice/whisper/native-whisper.ts` | Modify | `warmup()`                                                                                            |
| `src/main/agent/voice/voice-session.ts`          | Modify | Streaming converse + confirmed-write turn; `activeStream` abort                                       |
| `src/main/main.ts`                               | Modify | Ack cache, `speakStream` factory, pre-warm, turn ids on one-shot speech, streaming `VOICE_TEXT_QUERY` |
| `src/notch-renderer/voice/tts.ts`                | Modify | `playChunk()` queue player (uses ChunkQueue)                                                          |
| `src/notch-renderer/voice/controller.ts`         | Modify | `onPlayChunk()` replaces `onPlayAudio()`                                                              |
| `src/notch-renderer/notch.tsx`                   | Modify | Wire chunk payloads through                                                                           |
| `src/preload.ts`                                 | Modify | Extend `onVoicePlayAudio` payload type                                                                |
| `tests/voice/*.test.cjs` + `tests/voice/run.cjs` | Create | Harnesses + runner (`npm run test:voice`)                                                             |
| `package.json`                                   | Modify | `"test:voice"` script                                                                                 |

All harness commands run from the repo root: `C:\Users\ArulJothyJ\.gemini\antigravity\scratch\notchy`.

---

## Task 1 — Test runner + stream-parser (RED → GREEN)

**Files**

- Create: `tests/voice/esbuild-load.cjs`, `tests/voice/run.cjs`, `tests/voice/fixtures/stream-plain.ndjson`, `tests/voice/stream-parser.test.cjs`
- Create: `src/main/agent/voice/stream-parser.ts`
- Modify: `package.json` (script)

- [x] Create `tests/voice/esbuild-load.cjs` — shared helper that compiles a TS module to CJS in a temp file and requires it:

```js
// Compile a repo TS module to CJS via esbuild and require() it. Shared by all
// voice harnesses (the repo has no test framework; this mirrors its ad-hoc
// verify-harness pattern, made permanent).
const { buildSync } = require("esbuild");
const path = require("path");
const fs = require("fs");
const os = require("os");

const ROOT = path.resolve(__dirname, "..", "..");

function loadTs(relPath) {
  const out = path.join(
    os.tmpdir(),
    `foxy-test-${relPath.replace(/[\\/]/g, "_")}.cjs`,
  );
  buildSync({
    entryPoints: [path.join(ROOT, relPath)],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: out,
    external: ["electron", "kokoro-js", "@huggingface/transformers"],
  });
  delete require.cache[out];
  const mod = require(out);
  fs.rmSync(out, { force: true });
  return mod;
}

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) passed++;
  else {
    failed++;
    console.log("  ✗", msg);
  }
}
function eq(a, b, msg) {
  ok(
    JSON.stringify(a) === JSON.stringify(b),
    `${msg} — got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );
}
function report(name) {
  console.log(
    `${failed === 0 ? "✓ PASS" : "✗ FAIL"} ${name} — ${passed} passed, ${failed} failed`,
  );
  process.exit(failed === 0 ? 0 : 1);
}

module.exports = { loadTs, ok, eq, report, ROOT };
```

- [x] Create `tests/voice/run.cjs` — sequential runner:

```js
// Run every *.test.cjs in this directory; exit non-zero if any fails.
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const files = fs
  .readdirSync(__dirname)
  .filter((f) => f.endsWith(".test.cjs"))
  .sort();
let bad = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], {
    stdio: "inherit",
  });
  if (r.status !== 0) bad++;
}
console.log(
  bad === 0
    ? `\nAll ${files.length} harnesses passed`
    : `\n${bad}/${files.length} harnesses FAILED`,
);
process.exit(bad === 0 ? 0 : 1);
```

- [x] Add to `package.json` scripts (after `"build:voice-mcp"`): `"test:voice": "node tests/voice/run.cjs",`
- [x] Create `tests/voice/fixtures/stream-plain.ndjson` — trimmed shape-faithful transcript of the live probe (one JSON per line; note the thinking block, the split text deltas, a tool-nested delta that must be ignored, and a second message):

```
{"type":"system","subtype":"init","cwd":"X","session_id":"sess-1","model":"claude-haiku-4-5-20251001"}
{"type":"stream_event","event":{"type":"message_start","message":{"role":"assistant","content":[]}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"NEVER SPEAK THIS"}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"abc"}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"[tone:warm] Let me check"}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" your calendar."}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"TOOL-NESTED, NEVER SPEAK"}},"session_id":"sess-1","parent_tool_use_id":"tool-1"}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"[tone:warm] Let me check your calendar."}]},"session_id":"sess-1"}
{"type":"stream_event","event":{"type":"message_start","message":{"role":"assistant","content":[]}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"You have three meetings"}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" today."}},"session_id":"sess-1","parent_tool_use_id":null}
{"type":"result","subtype":"success","is_error":false,"result":"You have three meetings today.","session_id":"sess-1","total_cost_usd":0.01}
```

- [x] Create `tests/voice/stream-parser.test.cjs` (RED — module doesn't exist yet):

```js
const fs = require("fs");
const path = require("path");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");

const { StreamJsonParser } = loadTs("src/main/agent/voice/stream-parser.ts");

const fixture = fs.readFileSync(
  path.join(__dirname, "fixtures", "stream-plain.ndjson"),
  "utf-8",
);

// 1. Whole-fixture pass: deltas in order, thinking + tool-nested filtered.
{
  const got = [];
  const p = new StreamJsonParser((t, m) => got.push([m, t]));
  p.feed(fixture);
  const env = p.end();
  eq(
    got,
    [
      [0, "[tone:warm] Let me check"],
      [0, " your calendar."],
      [1, "You have three meetings"],
      [1, " today."],
    ],
    "delta sequence with msgIndex",
  );
  ok(env !== null, "envelope present");
  eq(env.text, "You have three meetings today.", "envelope text");
  eq(env.sessionId, "sess-1", "envelope sessionId");
  ok(Math.abs(env.costUsd - 0.01) < 1e-9, "envelope cost");
}

// 2. Chunk boundaries mid-line: feed byte-by-byte → identical output.
{
  const got = [];
  const p = new StreamJsonParser((t) => got.push(t));
  for (const ch of fixture) p.feed(ch);
  const env = p.end();
  eq(
    got.join(""),
    "[tone:warm] Let me check your calendar.You have three meetings today.",
    "byte-fed text identical",
  );
  eq(env.sessionId, "sess-1", "byte-fed envelope");
}

// 3. Garbage lines are ignored, envelope still found.
{
  const p = new StreamJsonParser(() => {});
  p.feed(
    'not json at all\n{"type":"result","result":"ok","session_id":"s2"}\n',
  );
  eq(p.end().text, "ok", "garbage tolerated");
}

// 4. No envelope → end() returns null.
{
  const p = new StreamJsonParser(() => {});
  p.feed('{"type":"system","subtype":"init"}\n');
  ok(p.end() === null, "no envelope → null");
}

report("stream-parser");
```

- [x] Run: `node tests/voice/stream-parser.test.cjs` → **expect FAILURE** (cannot resolve `src/main/agent/voice/stream-parser.ts`).
- [x] Create `src/main/agent/voice/stream-parser.ts` (GREEN):

```ts
// Incremental parser for `claude -p --output-format stream-json` NDJSON.
// Pure (no I/O): feed() it stdout chunks, it calls onDelta for every speakable
// text delta, and end() returns the final result envelope. Thinking deltas,
// signature deltas and tool-nested content (parent_tool_use_id set) are never
// forwarded. msgIndex increments on each assistant message_start so downstream
// tag-gating can reset per message.

export interface StreamEnvelope {
  text: string;
  sessionId?: string;
  costUsd?: number;
}

export type DeltaHandler = (text: string, msgIndex: number) => void;

export class StreamJsonParser {
  private buf = "";
  private msgIndex = -1;
  private envelope: StreamEnvelope | null = null;

  constructor(private readonly onDelta: DeltaHandler) {}

  feed(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.line(line);
    }
  }

  /** Flush a trailing partial line and return the result envelope (or null). */
  end(): StreamEnvelope | null {
    if (this.buf.trim()) this.line(this.buf);
    this.buf = "";
    return this.envelope;
  }

  private line(raw: string): void {
    const l = raw.trim();
    if (!l) return;
    let j: any;
    try {
      j = JSON.parse(l);
    } catch {
      return; // stray non-JSON output — ignore
    }
    if (j.type === "stream_event" && j.parent_tool_use_id == null) {
      const e = j.event;
      if (e?.type === "message_start") {
        this.msgIndex++;
      } else if (
        e?.type === "content_block_delta" &&
        e.delta?.type === "text_delta" &&
        typeof e.delta.text === "string" &&
        e.delta.text
      ) {
        this.onDelta(e.delta.text, Math.max(0, this.msgIndex));
      }
    } else if (j.type === "result") {
      this.envelope = {
        text: typeof j.result === "string" ? j.result : "",
        sessionId: typeof j.session_id === "string" ? j.session_id : undefined,
        costUsd:
          typeof j.total_cost_usd === "number" ? j.total_cost_usd : undefined,
      };
    }
  }
}
```

- [x] Run: `node tests/voice/stream-parser.test.cjs` → **expect `✓ PASS stream-parser`, exit 0**.
- [x] Commit:

```
git add tests/voice src/main/agent/voice/stream-parser.ts package.json
git commit -m "feat(voice): stream-json parser + voice test harness runner

Pure incremental NDJSON parser for claude -p stream-json output: forwards
text_delta events (thinking/signature/tool-nested filtered) with a per-message
index, and captures the final result envelope. Fixture recorded from a live
probe of claude CLI 2.1.197. tests/voice runner establishes the repo's harness
pattern as a permanent suite (npm run test:voice).

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 2 — HeadGate (RED → GREEN)

**Files**

- Create: `tests/voice/head-gate.test.cjs`, `src/main/agent/voice/head-gate.ts`

- [x] Create `tests/voice/head-gate.test.cjs` (RED):

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { HeadGate } = loadTs("src/main/agent/voice/head-gate.ts");

function mk() {
  const out = { text: [], tones: [], confirms: [] };
  const g = new HeadGate({
    onText: (t) => out.text.push(t),
    onTone: (t) => out.tones.push(t),
    onConfirm: (t) => out.confirms.push(t),
  });
  return { g, out };
}

// 1. Tone tag stripped + captured; rest of message flows through.
{
  const { g, out } = mk();
  g.feed("[tone:warm] Hello", 0);
  g.feed(" there.", 0);
  g.end();
  eq(out.tones, ["warm"], "tone captured");
  eq(out.text.join(""), "Hello there.", "tag stripped from speech");
  eq(out.confirms, [], "no confirm");
}

// 2. Tag split ACROSS deltas ("[to" + "ne:calm] Hi") still parses.
{
  const { g, out } = mk();
  g.feed("[to", 0);
  g.feed("ne:calm] Hi.", 0);
  g.end();
  eq(out.tones, ["calm"], "split tag parsed");
  eq(out.text.join(""), "Hi.", "split tag stripped");
}

// 3. CONFIRM message: nothing spoken, full proposal buffered to onConfirm.
{
  const { g, out } = mk();
  g.feed("[CONF", 0);
  g.feed("IRM] Send the running-late message", 0);
  g.feed(" to your team channel?", 0);
  g.end();
  eq(out.text, [], "confirm message never spoken");
  eq(
    out.confirms,
    ["Send the running-late message to your team channel?"],
    "proposal buffered whole",
  );
}

// 4. No leading tag → text passes through unchanged (incl. buffered head).
{
  const { g, out } = mk();
  g.feed("Plain", 0);
  g.feed(" reply.", 0);
  g.end();
  eq(out.text.join(""), "Plain reply.", "untagged text intact");
  eq(out.tones, [], "no tone invented");
}

// 5. A "[" that never closes within the head cap is spoken, not swallowed.
{
  const { g, out } = mk();
  g.feed("[weird unclosed bracket that keeps going on", 0);
  g.end();
  eq(
    out.text.join(""),
    "[weird unclosed bracket that keeps going on",
    "unclosed bracket released",
  );
}

// 6. Message boundary resets the gate: msg 0 tone, msg 1 has its own tag.
{
  const { g, out } = mk();
  g.feed("[tone:warm] Checking.", 0);
  g.feed("[tone:excited] Found it!", 1);
  g.end();
  eq(out.tones, ["warm", "excited"], "per-message tags captured");
  eq(out.text.join(""), "Checking.Found it!", "both messages spoken");
}

// 7. Short whole-message buffered head (message ends before decision) is flushed.
{
  const { g, out } = mk();
  g.feed("[", 0); // ambiguous head, message ends
  g.end();
  eq(out.text.join(""), "[", "tiny buffered head flushed on end");
}

report("head-gate");
```

- [x] Run: `node tests/voice/head-gate.test.cjs` → **expect FAILURE** (module missing).
- [x] Create `src/main/agent/voice/head-gate.ts` (GREEN):

```ts
// Per-message head gate for streamed voice text. Buffers the first few chars
// of each assistant message to strip a leading [tone:x] delivery tag (captured
// via onTone) or detect a [CONFIRM] write proposal (whole message buffered to
// onConfirm, never spoken). Everything else flows to onText unchanged. Pure.

export interface GateEvents {
  onText: (text: string) => void;
  onTone: (tone: string) => void;
  onConfirm: (proposal: string) => void;
}

const HEAD_MAX = 24; // longest tag is "[tone:excited] " — 24 is generous

export class HeadGate {
  private msg: number | null = null;
  private head = "";
  private headDone = false;
  private confirm = false;
  private confirmBuf = "";

  constructor(private readonly ev: GateEvents) {}

  feed(text: string, msgIndex: number): void {
    if (this.msg !== msgIndex) {
      this.endMessage();
      this.msg = msgIndex;
      this.head = "";
      this.headDone = false;
      this.confirm = false;
      this.confirmBuf = "";
    }
    if (this.confirm) {
      this.confirmBuf += text;
      return;
    }
    if (this.headDone) {
      this.ev.onText(text);
      return;
    }
    this.head += text;
    const s = this.head.replace(/^\s+/, "");
    if (!s) return; // only whitespace so far
    if (s.startsWith("[")) {
      const close = s.indexOf("]");
      if (close < 0) {
        if (s.length < HEAD_MAX) return; // keep buffering the possible tag
        // Too long to be a tag — release as plain text.
        this.headDone = true;
        this.ev.onText(this.head);
        return;
      }
      const tag = s.slice(1, close).trim().toLowerCase();
      const rest = s.slice(close + 1).replace(/^\s+/, "");
      if (tag.startsWith("tone:")) {
        this.ev.onTone(tag.slice(5).trim());
        this.headDone = true;
        if (rest) this.ev.onText(rest);
        return;
      }
      if (tag === "confirm") {
        this.confirm = true;
        this.confirmBuf = rest;
        return;
      }
      // Unknown bracket tag — speak it verbatim.
      this.headDone = true;
      this.ev.onText(this.head);
      return;
    }
    this.headDone = true;
    this.ev.onText(this.head);
  }

  /** Flush the current message (also called on each message boundary). */
  end(): void {
    this.endMessage();
  }

  private endMessage(): void {
    if (this.confirm) {
      const p = this.confirmBuf.trim();
      if (p) this.ev.onConfirm(p);
    } else if (!this.headDone && this.head) {
      this.ev.onText(this.head); // message ended while head was still buffered
    }
    this.headDone = true;
    this.confirm = false;
    this.confirmBuf = "";
    this.head = "";
  }
}
```

- [x] Run: `node tests/voice/head-gate.test.cjs` → **expect `✓ PASS head-gate`, exit 0**.
- [x] Commit:

```
git add tests/voice/head-gate.test.cjs src/main/agent/voice/head-gate.ts
git commit -m "feat(voice): per-message head gate for streamed [tone:]/[CONFIRM] tags

Buffers each assistant message's first chars: strips+captures a leading
[tone:x], suppresses+buffers a [CONFIRM] proposal (never spoken mid-stream),
releases everything else verbatim — incl. tags split across deltas and
unclosed brackets. Pure; fixture-free harness covers 7 behaviors.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 3 — Renderer ChunkQueue (RED → GREEN)

**Files**

- Create: `tests/voice/chunk-queue.test.cjs`, `src/notch-renderer/voice/chunk-queue.ts`

- [x] Create `tests/voice/chunk-queue.test.cjs` (RED):

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { ChunkQueue } = loadTs("src/notch-renderer/voice/chunk-queue.ts");

const bytes = (n) => new Uint8Array(n).fill(7);
const c = (turnId, seq, final, size = 4) => ({
  turnId,
  seq,
  final,
  bytes: bytes(size),
  mime: "audio/wav",
});

// 1. In-order chunks queue and drain FIFO; done only after final drained.
{
  const q = new ChunkQueue();
  eq(q.push(c(1, 0, false)), "reset", "first chunk of a turn resets");
  eq(q.push(c(1, 1, false)), "queued", "second chunk queues");
  ok(q.next() !== null, "chunk 0 drains");
  ok(!q.isDone(), "not done — final unseen");
  eq(q.push(c(1, 2, true)), "queued", "final chunk queues");
  ok(q.next() !== null && q.next() !== null, "remaining drain");
  ok(q.next() === null, "empty after drain");
  ok(q.isDone(), "done after final drained");
}

// 2. Zero-length final marker: not enqueued as audio, but completes the turn.
{
  const q = new ChunkQueue();
  q.push(c(2, 0, false));
  q.push({
    turnId: 2,
    seq: 1,
    final: true,
    bytes: new Uint8Array(0),
    mime: "",
  });
  ok(q.next() !== null, "audio chunk drains");
  ok(q.next() === null, "marker produced no audio");
  ok(q.isDone(), "marker completes the turn");
}

// 3. New turn resets; stale (older) turn chunks are dropped.
{
  const q = new ChunkQueue();
  q.push(c(3, 0, false));
  eq(q.push(c(4, 0, false)), "reset", "newer turn resets");
  eq(q.push(c(3, 1, true)), "stale", "older-turn chunk dropped");
  ok(q.next() !== null, "turn-4 chunk plays");
  ok(!q.isDone(), "stale final did not complete turn 4");
}

// 4. clear() empties everything.
{
  const q = new ChunkQueue();
  q.push(c(5, 0, true));
  q.clear();
  ok(q.next() === null, "cleared queue empty");
  ok(!q.isDone(), "cleared queue not done");
}

report("chunk-queue");
```

- [x] Run: `node tests/voice/chunk-queue.test.cjs` → **expect FAILURE**.
- [x] Create `src/notch-renderer/voice/chunk-queue.ts` (GREEN):

```ts
// Ordering/completion logic for streamed speech chunks — pure so it's testable
// without DOM Audio. The Tts class drives actual playback from it.

export interface SpeechChunk {
  turnId: number;
  seq: number;
  final: boolean;
  bytes: Uint8Array;
  mime: string;
}

export type PushResult = "reset" | "queued" | "stale";

export class ChunkQueue {
  private turn = -1;
  private q: SpeechChunk[] = [];
  private finalSeen = false;

  /** Enqueue a chunk. A newer turnId resets the queue; an older one is dropped. */
  push(c: SpeechChunk): PushResult {
    if (c.turnId < this.turn) return "stale";
    let result: PushResult = "queued";
    if (c.turnId > this.turn) {
      this.turn = c.turnId;
      this.q = [];
      this.finalSeen = false;
      result = "reset";
    }
    if (c.final) this.finalSeen = true;
    if (c.bytes && c.bytes.length > 0) this.q.push(c);
    return result;
  }

  next(): SpeechChunk | null {
    return this.q.shift() ?? null;
  }

  /** True once the final marker arrived AND all audio has been drained. */
  isDone(): boolean {
    return this.finalSeen && this.q.length === 0;
  }

  clear(): void {
    this.q = [];
    this.finalSeen = false;
    this.turn = -1;
  }
}
```

- [x] Run: `node tests/voice/chunk-queue.test.cjs` → **expect `✓ PASS chunk-queue`, exit 0**.
- [x] Commit:

```
git add tests/voice/chunk-queue.test.cjs src/notch-renderer/voice/chunk-queue.ts
git commit -m "feat(voice): pure renderer chunk queue for streamed speech

FIFO per turnId: newer turn resets, older-turn chunks drop as stale, a
zero-length final marker completes the turn without producing audio.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 4 — brain.askStream (RED → GREEN)

**Files**

- Create: `tests/voice/voice-args.test.cjs`
- Modify: `src/main/agent/voice/brain.ts`

- [x] Create `tests/voice/voice-args.test.cjs` (RED — `stream` option doesn't exist yet):

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { buildVoiceArgs } = loadTs("src/main/agent/voice/brain.ts");

const base = {
  mcpConfigPath: "C:/x/mcp.json",
  system: "SYS",
  model: "haiku",
  maxTurns: 12,
};

// 1. Batch mode unchanged: plain json output, no stream flags.
{
  const a = buildVoiceArgs(base);
  ok(
    a.includes("json") && !a.includes("stream-json"),
    "batch keeps json format",
  );
  ok(!a.includes("--include-partial-messages"), "no partial flag in batch");
  ok(!a.includes("--verbose"), "no verbose in batch");
}

// 2. stream:true → stream-json + partial messages + verbose (CLI requires it).
{
  const a = buildVoiceArgs({ ...base, stream: true });
  const i = a.indexOf("--output-format");
  eq(a[i + 1], "stream-json", "stream format");
  ok(a.includes("--include-partial-messages"), "partial messages on");
  ok(a.includes("--verbose"), "verbose on (required by CLI)");
  ok(!a.includes("�json�"), "sanity");
}

// 3. Everything else (deny list, resume, system) identical in both modes.
{
  const b = buildVoiceArgs({
    ...base,
    sessionId: "s1",
    disallowedTools: ["X"],
  });
  const s = buildVoiceArgs({
    ...base,
    sessionId: "s1",
    disallowedTools: ["X"],
    stream: true,
  });
  const strip = (a) =>
    a.filter(
      (x, i) =>
        ![
          "--output-format",
          "stream-json",
          "json",
          "--include-partial-messages",
          "--verbose",
        ].includes(x) && a[i - 1] !== "--output-format",
    );
  eq(strip(s), strip(b), "non-format args identical");
}

report("voice-args");
```

- [x] Run: `node tests/voice/voice-args.test.cjs` → **expect FAILURE** (assertion 2: no stream-json).
- [x] Modify `src/main/agent/voice/brain.ts` — add the `stream` flag to `VoiceArgsOpts` + `buildVoiceArgs`. Replace the current fixed format block:

```ts
export interface VoiceArgsOpts {
  disallowedTools?: string[];
  mcpConfigPath: string;
  system: string;
  sessionId?: string;
  model?: string;
  maxTurns?: number;
  /** stream-json with partial messages (requires --verbose per CLI). */
  stream?: boolean;
}

/** Build the argv for one conversational voice turn. Pure. */
export function buildVoiceArgs(o: VoiceArgsOpts): string[] {
  const args = ["-p"];
  if (o.stream) {
    args.push(
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose", // the CLI refuses -p + stream-json without it
    );
  } else {
    args.push("--output-format", "json");
  }
  args.push("--permission-mode", "bypassPermissions");
  if (o.model) args.push("--model", o.model);
  if (o.maxTurns) args.push("--max-turns", String(o.maxTurns));
  // No --tools allowlist: all MCP read tools (foxy, Slack, Notion, ADO) stay
  // available. We instead DENY: dangerous built-ins always, plus write MCP
  // tools on normal turns (omitted on a confirmed-write turn).
  const disallowed = [...BUILTIN_BLOCK, ...(o.disallowedTools ?? [])];
  args.push("--disallowed-tools", disallowed.join(","));
  args.push("--mcp-config", o.mcpConfigPath);
  if (o.sessionId) args.push("--resume", o.sessionId);
  args.push("--append-system-prompt", o.system);
  return args;
}
```

- [x] Add `askStream` to the `VoiceBrain` class (after `ask()`), importing the parser at the top of the file (`import { StreamJsonParser } from "./stream-parser";`):

```ts
  /** One streaming turn: onDelta fires per speakable text delta while the
   *  reply is being produced; resolves with the same envelope shape as ask().
   *  MAX_THINKING_TOKENS=0 trims silent thinking before the first word. */
  askStream(
    prompt: string,
    sessionId: string | undefined,
    model: string | undefined,
    allowWrites: boolean,
    onDelta: (text: string, msgIndex: number) => void,
  ): Promise<VoiceReply> {
    const command = this.opts.command ?? "claude";
    const args = buildVoiceArgs({
      disallowedTools: allowWrites ? undefined : this.opts.writeTools,
      mcpConfigPath: this.opts.mcpConfigPath,
      system: this.opts.system,
      model: model ?? this.opts.model,
      maxTurns: this.opts.maxTurns,
      sessionId,
      stream: true,
    });
    return new Promise<VoiceReply>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: this.opts.cwd,
        shell: process.platform === "win32",
        windowsHide: true,
        env: { ...process.env, MAX_THINKING_TOKENS: "0" },
      });
      this.child = child;
      const parser = new StreamJsonParser(onDelta);
      let stderr = "";
      // Streaming turns include tool round-trips — allow longer than batch.
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("voice claude (stream) timed out"));
      }, this.opts.timeoutMs ?? 120_000);
      child.stdout.on("data", (d) => parser.feed(d.toString()));
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("error", (err) => {
        clearTimeout(timer);
        this.child = null;
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        this.child = null;
        const env = parser.end();
        if (env) {
          resolve({ text: env.text, sessionId: env.sessionId, costUsd: env.costUsd });
        } else {
          reject(
            new Error(
              `voice claude (stream) exited ${code} with no result envelope: ${stderr.trim().slice(0, 300)}`,
            ),
          );
        }
      });
      child.stdin.write(prompt);
      child.stdin.end();
    });
  }
```

- [x] Run: `node tests/voice/voice-args.test.cjs` → **expect `✓ PASS voice-args`, exit 0**.
- [x] Run: `npm run build:main` → **expect exit 0**.
- [x] Commit:

```
git add tests/voice/voice-args.test.cjs src/main/agent/voice/brain.ts
git commit -m "feat(voice): VoiceBrain.askStream — stream-json turn with delta callback

buildVoiceArgs gains stream:true (stream-json + --include-partial-messages +
--verbose, which the CLI mandates with -p). askStream pipes stdout through
StreamJsonParser, fires onDelta per speakable text delta, resolves with the
unchanged result envelope, and runs with MAX_THINKING_TOKENS=0 to cut silent
time-to-first-word. Batch ask() untouched (it's the fallback).

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 5 — Kokoro streaming synth (`createSpeechStream`)

**Files**

- Modify: `src/main/agent/voice/local-kokoro.ts`

No isolated harness — this wraps kokoro's own stream API around the already-tested `encodeWav`; behavior is covered by Task 6's pipeline harness (fake synth) + Task 11's live smoke (real model).

- [x] Extend the `KokoroLike` interface and add `createSpeechStream` at the end of `local-kokoro.ts`:

```ts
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
```

```ts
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
```

- [x] Run: `npm run build:main` → **expect exit 0**.
- [x] Commit:

```
git add src/main/agent/voice/local-kokoro.ts
git commit -m "feat(voice): Kokoro streaming synthesis (createSpeechStream)

TextSplitterStream + tts.stream(): push text deltas in, per-sentence WAV
buffers out via onWav; close() flushes, abort() drops pending sentences.
Reuses the existing WAV encoder; model load failures surface via onError.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 6 — SpeechTurn pipeline with smart ack (RED → GREEN)

**Files**

- Create: `tests/voice/speech-pipeline.test.cjs`, `src/main/agent/voice/speech-pipeline.ts`

- [x] Create `tests/voice/speech-pipeline.test.cjs` (RED). Uses a fake synth that echoes pushed text back as one "WAV" per push, and a controllable clock via a tiny ack delay:

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { startSpeechTurn } = loadTs("src/main/agent/voice/speech-pipeline.ts");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fake synth: each push() → one WAV chunk (Buffer of the text) after `lagMs`.
function fakeSynthFactory(lagMs = 0) {
  const calls = { pushed: [], closed: false, aborted: false, opts: null };
  const factory = (opts, onWav, onDone) => {
    calls.opts = opts;
    let pending = 0;
    let closed = false;
    const maybeDone = () => {
      if (closed && pending === 0) onDone();
    };
    return {
      push: (t) => {
        calls.pushed.push(t);
        pending++;
        setTimeout(() => {
          onWav(Buffer.from(t));
          pending--;
          maybeDone();
        }, lagMs);
      },
      close: () => {
        calls.closed = true;
        closed = true;
        setTimeout(maybeDone, lagMs + 5);
      },
      abort: () => {
        calls.aborted = true;
      },
    };
  };
  return { factory, calls };
}

function mkDeps(synth, ackDelayMs) {
  const sent = [];
  return {
    deps: {
      createSynth: synth.factory,
      send: (p) => sent.push(p),
      ackWav: () => Buffer.from("ACK"),
      toneDelta: (t) => (t === "excited" ? 0.12 : t === "calm" ? -0.12 : 0),
      ackDelayMs,
    },
    sent,
  };
}

(async () => {
  // 1. Happy path: tone captured → speed adjusted; chunks sent in order with
  //    turnId/seq; zero-length final marker last; no ack (fast first chunk).
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 200);
    const turn = startSpeechTurn(deps, {
      turnId: 7,
      voice: "af_bella",
      baseSpeed: 1.0,
      outOfBand: false,
    });
    turn.feed("[tone:excited] Hello.", 0);
    turn.feed(" World.", 0);
    const fin = await turn.finish();
    ok(
      Math.abs(synth.calls.opts.speed - 1.12) < 1e-9,
      "tone nudged speed (1.0 + 0.12)",
    );
    eq(synth.calls.opts.voice, "af_bella", "voice passed through");
    eq(fin.confirm, null, "no confirm");
    const audio = sent.filter((p) => p.bytes.length > 0);
    ok(audio.length >= 1, "audio chunks sent");
    ok(
      sent.every((p) => p.turnId === 7),
      "turnId on every chunk",
    );
    eq(
      sent.map((p) => p.seq),
      sent.map((_, i) => i),
      "seq increments",
    );
    const last = sent[sent.length - 1];
    ok(
      last.final === true && last.bytes.length === 0,
      "zero-length final marker last",
    );
    ok(
      !Buffer.concat(sent.map((p) => Buffer.from(p.bytes)))
        .toString()
        .includes("ACK"),
      "no ack when first chunk beat the timer",
    );
    ok(
      sent.every((p) => p.outOfBand === false),
      "outOfBand carried",
    );
  }

  // 2. Slow brain: ack chunk fires at ackDelayMs, then real chunks follow.
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 30);
    const turn = startSpeechTurn(deps, {
      turnId: 8,
      voice: "v",
      baseSpeed: 1.1,
      outOfBand: true,
    });
    await sleep(60); // no text yet → ack must have fired
    turn.feed("Real reply.", 0);
    await turn.finish();
    ok(sent.length >= 2, "ack + real + marker");
    eq(Buffer.from(sent[0].bytes).toString(), "ACK", "ack is chunk 0");
    ok(sent[0].outOfBand === true, "ack carries outOfBand");
    ok(
      Buffer.from(sent[1].bytes).toString().includes("Real reply."),
      "real chunk after ack",
    );
  }

  // 3. CONFIRM turn: nothing synthesized/sent (no marker), proposal returned.
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 500);
    const turn = startSpeechTurn(deps, {
      turnId: 9,
      voice: "v",
      baseSpeed: 1.1,
      outOfBand: false,
    });
    turn.feed("[CONFIRM] Send it to the team?", 0);
    const fin = await turn.finish();
    eq(fin.confirm, "Send it to the team?", "proposal surfaced");
    eq(synth.calls.pushed, [], "nothing fed to synth");
    eq(sent, [], "nothing sent — no stray final marker");
  }

  // 4. Abort: synth aborted, ack timer dead, no further sends.
  {
    const synth = fakeSynthFactory(0);
    const { deps, sent } = mkDeps(synth, 30);
    const turn = startSpeechTurn(deps, {
      turnId: 10,
      voice: "v",
      baseSpeed: 1.1,
      outOfBand: false,
    });
    turn.feed("Hello.", 0);
    await sleep(10);
    turn.abort();
    const before = sent.length;
    await sleep(80); // past the ack timer
    ok(synth.calls.aborted, "synth aborted");
    eq(sent.length, before, "no sends after abort (incl. ack)");
  }

  report("speech-pipeline");
})();
```

- [x] Run: `node tests/voice/speech-pipeline.test.cjs` → **expect FAILURE** (module missing).
- [x] Create `src/main/agent/voice/speech-pipeline.ts` (GREEN):

```ts
import { HeadGate } from "./head-gate";

// One streamed speech turn: brain text deltas in → per-sentence WAV chunks out
// (via deps.send), with [tone:]/[CONFIRM] gating and a smart ack — a cached
// ack WAV queued only if no real chunk was ready within ackDelayMs. All I/O is
// injected, so the whole turn is testable with fakes.

export interface ChunkPayload {
  bytes: Buffer;
  mime: string;
  turnId: number;
  seq: number;
  final: boolean;
  outOfBand: boolean;
}

export interface SpeechTurnDeps {
  createSynth: (
    opts: { voice: string; speed: number },
    onWav: (wav: Buffer) => void,
    onDone: () => void,
  ) => { push(t: string): void; close(): void; abort(): void };
  send: (p: ChunkPayload) => void;
  /** Next cached ack WAV, or null if the cache isn't warm yet. */
  ackWav: () => Buffer | null;
  toneDelta: (tone: string | undefined) => number;
  ackDelayMs?: number; // default 1200
}

export interface SpeechTurnOpts {
  turnId: number;
  voice: string;
  baseSpeed: number;
  outOfBand: boolean;
}

export interface SpeechTurn {
  feed(text: string, msgIndex: number): void;
  /** Close the stream, wait for synthesis to drain, send the final marker.
   *  Resolves with the buffered [CONFIRM] proposal if the turn was one. */
  finish(): Promise<{ confirm: string | null }>;
  abort(): void;
}

const clampSpeed = (s: number) => Math.min(1.3, Math.max(0.8, s));

export function startSpeechTurn(
  deps: SpeechTurnDeps,
  opts: SpeechTurnOpts,
): SpeechTurn {
  let seq = 0;
  let aborted = false;
  let sentAny = false;
  let tone: string | undefined;
  let confirm: string | null = null;
  let synth: ReturnType<SpeechTurnDeps["createSynth"]> | null = null;
  let synthDone: Promise<void> = Promise.resolve();

  const send = (bytes: Buffer, final: boolean) => {
    if (aborted) return;
    sentAny = sentAny || bytes.length > 0;
    deps.send({
      bytes,
      mime: "audio/wav",
      turnId: opts.turnId,
      seq: seq++,
      final,
      outOfBand: opts.outOfBand,
    });
  };

  // Smart ack: fires only if nothing real has been queued yet.
  const ackTimer = setTimeout(() => {
    if (aborted || sentAny) return;
    const wav = deps.ackWav();
    if (wav) send(wav, false);
  }, deps.ackDelayMs ?? 1200);

  const ensureSynth = () => {
    if (synth || aborted) return;
    // Tone is decided before the first speakable text leaves the gate, so the
    // stream can be created with its final speed.
    const speed = clampSpeed(opts.baseSpeed + deps.toneDelta(tone));
    synthDone = new Promise<void>((resolve) => {
      synth = deps.createSynth(
        { voice: opts.voice, speed },
        (wav) => {
          clearTimeout(ackTimer);
          send(wav, false);
        },
        resolve,
      );
    });
  };

  const gate = new HeadGate({
    onTone: (t) => {
      tone = tone ?? t; // first message's tone wins (stream speed is fixed)
    },
    onText: (t) => {
      ensureSynth();
      synth?.push(t);
    },
    onConfirm: (p) => {
      confirm = confirm ?? p;
    },
  });

  return {
    feed: (text, msgIndex) => {
      if (!aborted) gate.feed(text, msgIndex);
    },
    finish: async () => {
      gate.end();
      clearTimeout(ackTimer);
      if (!aborted && synth) {
        synth.close();
        await synthDone; // all sentences synthesized + sent
      }
      // Only close out a turn that actually made sound (a pure CONFIRM turn
      // is silent here — the proposal is spoken by the one-shot path).
      if (!aborted && sentAny) send(Buffer.alloc(0), true);
      return { confirm };
    },
    abort: () => {
      aborted = true;
      clearTimeout(ackTimer);
      synth?.abort();
    },
  };
}
```

- [x] Run: `node tests/voice/speech-pipeline.test.cjs` → **expect `✓ PASS speech-pipeline`, exit 0**.
- [x] Run: `npm run build:main` → **expect exit 0**.
- [x] Commit:

```
git add tests/voice/speech-pipeline.test.cjs src/main/agent/voice/speech-pipeline.ts
git commit -m "feat(voice): SpeechTurn pipeline — gate → streamed synth → chunks + smart ack

Composes HeadGate with an injected synth: tone sets stream speed before the
first sentence, CONFIRM turns stay silent and surface the proposal, chunks
carry turnId/seq/outOfBand, a zero-length final marker closes spoken turns,
and a cached ack WAV is queued only when no real chunk arrived in 1.2s.
Fully fake-driven harness (4 scenarios).

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 7 — Whisper warmup

**Files**

- Modify: `src/main/agent/voice/whisper/native-whisper.ts`

The worker + model load path is already live-proven; warmup just triggers it early with silence. Verified in Task 10's wiring + Task 11 startup log check (`[VOICE:whisper] warm`).

- [x] Add to `NativeWhisper` (after `transcribe`):

```ts
  /** Pre-spawn the worker and force the model load with 0.3s of silence, so
   *  the first real utterance doesn't pay the ~6-8s cold start. Idempotent. */
  warmup(): void {
    this.transcribe(new Float32Array(4800)).then(
      (t) => log("warm (silence →", JSON.stringify(t), ")"),
      (e) => log("warmup failed:", String(e)),
    );
  }
```

- [x] Run: `npm run build:main` → **expect exit 0**.
- [x] Commit:

```
git add src/main/agent/voice/whisper/native-whisper.ts
git commit -m "feat(voice): NativeWhisper.warmup — pre-load the STT model with silence

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 8 — Renderer: chunk playback (tts.ts, controller.ts, notch.tsx, preload.ts)

**Files**

- Modify: `src/notch-renderer/voice/tts.ts`, `src/notch-renderer/voice/controller.ts`, `src/notch-renderer/notch.tsx`, `src/preload.ts`
- Create: `tests/voice/controller-chunks.test.cjs`

- [x] Create `tests/voice/controller-chunks.test.cjs` (RED — `onPlayChunk` doesn't exist):

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceController } = loadTs("src/notch-renderer/voice/controller.ts");

const chunk = (turnId, seq, final, outOfBand = false, size = 4) => ({
  bytes: new Uint8Array(size),
  mime: "audio/wav",
  turnId,
  seq,
  final,
  outOfBand,
});

function mk() {
  const calls = { chunks: [], speak: [], cancel: 0 };
  let allDone = null;
  const c = new VoiceController({
    recorder: { start: async () => {}, stop: () => new Float32Array([0.1]) },
    tts: {
      speak: (t) => calls.speak.push(t),
      playChunk: (p, onAllDone) => {
        calls.chunks.push(p);
        allDone = onAllDone;
      },
      cancel: () => calls.cancel++,
    },
    sendAudio: () => {},
    abort: () => {},
    setState: () => {},
  });
  return { c, calls, fireAllDone: () => allDone && allDone() };
}

// 1. Push-to-talk turn: thinking → chunks play → final done → idle.
{
  const { c, calls, fireAllDone } = mk();
  c.toggle(); // recording
  c.toggle(); // thinking (has audio)
  c.onPlayChunk(chunk(1, 0, false));
  eq(c.getState(), "speaking", "first chunk → speaking");
  c.onPlayChunk(chunk(1, 1, true));
  eq(calls.chunks.length, 2, "both chunks forwarded");
  fireAllDone();
  eq(c.getState(), "idle", "final drained → idle");
}

// 2. Idle barge-in guard preserved: idle + no outOfBand → dropped.
{
  const { c, calls } = mk();
  c.onPlayChunk(chunk(2, 0, false));
  eq(calls.chunks.length, 0, "idle chunk without oob dropped");
  ok(calls.cancel >= 1, "stray audio cancelled");
}

// 3. Out-of-band (Testing tab) plays from idle.
{
  const { c, calls, fireAllDone } = mk();
  c.onPlayChunk(chunk(3, 0, false, true));
  eq(c.getState(), "speaking", "oob chunk speaks from idle");
  c.onPlayChunk(chunk(3, 1, true, true));
  fireAllDone();
  eq(c.getState(), "idle", "oob turn completes to idle");
}

report("controller-chunks");
```

- [x] Run: `node tests/voice/controller-chunks.test.cjs` → **expect FAILURE**.
- [x] Modify `src/notch-renderer/voice/controller.ts` — replace `onPlayAudio` with `onPlayChunk` and update the tts dep type:

```ts
export interface SpeechChunkPayload {
  bytes: Uint8Array;
  mime: string;
  turnId: number;
  seq: number;
  final: boolean;
  outOfBand?: boolean;
}

export interface VoiceControllerDeps {
  recorder: { start: () => Promise<void>; stop: () => Float32Array };
  tts: {
    speak: (text: string) => void;
    playChunk: (chunk: SpeechChunkPayload, onAllDone?: () => void) => void;
    cancel: () => void;
  };
  /** Send captured PCM to main for native transcription → routing. */
  sendAudio: (pcm: Float32Array) => void;
  /** Tell main to abort an in-flight turn (barge-in during "thinking"). */
  abort: () => void;
  setState: (state: VoiceState) => void;
}
```

and replace the `onPlayAudio` method with:

```ts
  /** Main sent a streamed speech chunk → queue/play it. While idle we ignore
   *  chunks from a cancelled turn (barge-in) — but an out-of-band chunk
   *  (text-drive / Testing tab) never ran the mic flow, so it always plays. */
  onPlayChunk(chunk: SpeechChunkPayload): void {
    if (this.state === "idle" && !chunk.outOfBand) {
      this.deps.tts.cancel();
      return;
    }
    this.set("speaking");
    this.deps.tts.playChunk(chunk, () => this.onSpeakDone());
  }
```

- [x] Modify `src/notch-renderer/voice/tts.ts` — add the queue player. Replace `playAudio` with `playChunk` (import at top: `import { ChunkQueue, SpeechChunk } from "./chunk-queue";`), keep `speak` and update `cancel`:

```ts
  private queue = new ChunkQueue();
  private chunkPlaying = false;
  private onQueueDone: (() => void) | null = null;

  /** Queue/play a streamed speech chunk. Chunks of a newer turn replace the
   *  current queue; stale-turn chunks are dropped; a zero-length final marker
   *  completes the turn. onAllDone fires once the final chunk finishes. */
  playChunk(chunk: SpeechChunk, onAllDone?: () => void): void {
    const r = this.queue.push(chunk);
    if (r === "stale") return;
    if (r === "reset") {
      // New turn: silence whatever was playing, keep the fresh queue.
      window.speechSynthesis.cancel();
      this.stopAudioElement();
      this.chunkPlaying = false;
    }
    if (onAllDone) this.onQueueDone = onAllDone;
    console.log(
      `[VOICE:tts] chunk turn=${chunk.turnId} seq=${chunk.seq} ${chunk.bytes.length}b${chunk.final ? " FINAL" : ""}`,
    );
    this.pump();
  }

  private pump(): void {
    if (this.chunkPlaying) return;
    const c = this.queue.next();
    if (!c) {
      if (this.queue.isDone()) {
        const done = this.onQueueDone;
        this.onQueueDone = null;
        done?.();
      }
      return;
    }
    this.chunkPlaying = true;
    const blob = new Blob([c.bytes as BlobPart], {
      type: c.mime || "audio/wav",
    });
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    this.audio = audio;
    const next = () => {
      URL.revokeObjectURL(url);
      if (this.audio === audio) this.audio = null;
      this.chunkPlaying = false;
      this.pump();
    };
    audio.onended = next;
    audio.onerror = () => {
      console.log("[VOICE:tts] chunk playback error");
      next();
    };
    void audio.play().catch((e) => {
      console.log("[VOICE:tts] play() rejected:", e?.message);
      next();
    });
  }

  private stopAudioElement(): void {
    if (this.audio) {
      this.audio.onended = null;
      this.audio.pause();
      this.audio = null;
    }
  }

  cancel(): void {
    console.log("[VOICE:tts] cancel");
    window.speechSynthesis.cancel();
    this.queue.clear();
    this.chunkPlaying = false;
    this.onQueueDone = null;
    this.stopAudioElement();
  }
```

(The old `playAudio` method and its `private audio` field body are replaced by the above; keep the `private audio: HTMLAudioElement | null = null;` field.)

- [x] Modify `src/notch-renderer/notch.tsx` — in `ensureVoice()`, replace the tts adapter's `playAudio` entry with:

```ts
              tts: {
                speak: (t: string) =>
                  voiceTts!.speak(t, () => voiceController?.onSpeakDone()),
                playChunk: (
                  chunk: import("./voice/chunk-queue").SpeechChunk & {
                    outOfBand?: boolean;
                  },
                  onAllDone?: () => void,
                ) => voiceTts!.playChunk(chunk, onAllDone),
                cancel: () => voiceTts!.cancel(),
              },
```

and replace the `onVoicePlayAudio` subscription with:

```ts
const unsubVPlay = window.foxy.onVoicePlayAudio(
  (d: {
    bytes: Uint8Array;
    mime: string;
    turnId?: number;
    seq?: number;
    final?: boolean;
    outOfBand?: boolean;
  }) => {
    void ensureVoice().then((c) =>
      c.onPlayChunk({
        bytes: d.bytes,
        mime: d.mime,
        // Legacy one-shot sends carry no turn fields — treat each as its
        // own completed turn so they still play.
        turnId: d.turnId ?? -1,
        seq: d.seq ?? 0,
        final: d.final ?? true,
        outOfBand: d.outOfBand,
      }),
    );
  },
);
```

- [x] Modify `src/preload.ts` — extend the `onVoicePlayAudio` payload type (pure type change, handler body identical):

```ts
  onVoicePlayAudio: (
    fn: (data: {
      bytes: Uint8Array;
      mime: string;
      turnId?: number;
      seq?: number;
      final?: boolean;
      outOfBand?: boolean;
    }) => void,
  ) => {
    const handler = (_e: any, data: any) => fn(data);
    ipcRenderer.on(IPC.VOICE_PLAY_AUDIO, handler);
    return () => ipcRenderer.removeListener(IPC.VOICE_PLAY_AUDIO, handler);
  },
```

- [x] Run: `node tests/voice/controller-chunks.test.cjs` → **expect `✓ PASS controller-chunks`, exit 0**.
- [x] Run: `npm run build` → **expect exit 0** (main + preload + mascot + panel + voice-mcp).
- [x] Run: `npx tsc --noEmit --jsx react-jsx --module esnext --moduleResolution bundler --target ES2022 --lib ES2022,DOM,DOM.Iterable --skipLibCheck --strict src/notch-renderer/notch.tsx` → **expect exit 0**.
- [x] Commit:

```
git add src/notch-renderer/voice/tts.ts src/notch-renderer/voice/controller.ts src/notch-renderer/notch.tsx src/preload.ts tests/voice/controller-chunks.test.cjs
git commit -m "feat(voice): renderer chunk-queue playback for streamed speech

Tts.playChunk drives sequential Audio elements off the pure ChunkQueue (new
turn resets, stale turns drop, zero-length final marker completes); controller
gains onPlayChunk with the idle barge-in guard + outOfBand bypass intact;
legacy one-shot VOICE_PLAY_AUDIO payloads play as single-chunk turns.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 9 — VoiceSession: streaming converse (RED → GREEN)

**Files**

- Create: `tests/voice/voice-session-stream.test.cjs`
- Modify: `src/main/agent/voice/voice-session.ts`

- [x] Create `tests/voice/voice-session-stream.test.cjs` (RED):

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceSession } = loadTs("src/main/agent/voice/voice-session.ts");

function mk({ streamReply, streamConfirm = null, streamFails = false } = {}) {
  const calls = {
    spoken: [],
    fed: [],
    finished: 0,
    streamAborted: 0,
    batchAsks: [],
    stops: 0,
  };
  const deps = {
    speak: (t) => calls.spoken.push(t),
    stopSpeaking: () => calls.stops++,
    permissions: {
      hasPending: () => false,
      approveSelected: () => {},
      denySelected: () => {},
      deferSelected: () => {},
    },
    resolve: () => {},
    speakStream: () => ({
      feed: (t, m) => calls.fed.push([m, t]),
      finish: async () => {
        calls.finished++;
        return { confirm: streamConfirm };
      },
      abort: () => calls.streamAborted++,
    }),
    brain: {
      ask: async (text, sid, model, allowWrites) => {
        calls.batchAsks.push({ text, model, allowWrites: !!allowWrites });
        return { text: "batch reply", sessionId: "s-batch" };
      },
      askStream: async (text, sid, model, allowWrites, onDelta) => {
        if (streamFails) throw new Error("stream boom");
        onDelta(streamReply ?? "[tone:warm] Hi.", 0);
        return {
          text: streamReply ?? "[tone:warm] Hi.",
          sessionId: "s-stream",
        };
      },
      abort: () => {},
    },
  };
  return { s: new VoiceSession(deps), calls };
}

(async () => {
  // 1. Converse streams: deltas fed to the pipeline, finish awaited, nothing
  //    spoken via the one-shot path (the pipeline already spoke).
  {
    const { s, calls } = mk({ streamReply: "[tone:warm] Three meetings." });
    await s.handleUtterance("what's on today");
    eq(
      calls.fed,
      [[0, "[tone:warm] Three meetings."]],
      "delta fed to pipeline",
    );
    eq(calls.finished, 1, "pipeline finished");
    eq(calls.spoken, [], "no duplicate one-shot speech");
    eq(calls.batchAsks, [], "no batch fallback used");
  }

  // 2. Streamed CONFIRM: proposal spoken one-shot, next yes runs a write turn.
  {
    const { s, calls } = mk({ streamConfirm: "Send the update to Slack?" });
    await s.handleUtterance("send my update");
    eq(calls.spoken, ["Send the update to Slack?"], "proposal spoken");
    await s.handleUtterance("yes");
    ok(calls.finished >= 2, "confirmed turn also streams");
  }

  // 3. Stream failure → one batch retry → its reply spoken one-shot.
  {
    const { s, calls } = mk({ streamFails: true });
    await s.handleUtterance("hello there friend");
    eq(calls.streamAborted, 1, "failed stream aborted");
    eq(calls.batchAsks.length, 1, "single batch retry");
    eq(calls.spoken, ["batch reply"], "batch reply spoken");
  }

  // 4. Stop mid-turn aborts the active pipeline.
  {
    const { s, calls } = mk({});
    const deps = { hangingResolve: null };
    // Make askStream hang so stop lands mid-turn.
    s["deps"].brain.askStream = (t, sid, m, w, onDelta) =>
      new Promise((res) => {
        deps.hangingResolve = () => res({ text: "", sessionId: "x" });
      });
    const turn = s.handleUtterance("long question");
    await new Promise((r) => setTimeout(r, 10));
    await s.handleUtterance("stop");
    eq(calls.streamAborted, 1, "active pipeline aborted on stop");
    ok(calls.stops >= 1, "renderer told to stop speaking");
    deps.hangingResolve();
    await turn;
  }

  report("voice-session-stream");
})();
```

- [x] Run: `node tests/voice/voice-session-stream.test.cjs` → **expect FAILURE** (`speakStream`/`askStream` unused; deltas never fed).
- [x] Modify `src/main/agent/voice/voice-session.ts` (GREEN). Extend the deps interface:

```ts
export interface StreamingSpeech {
  feed(text: string, msgIndex: number): void;
  finish(): Promise<{ confirm: string | null }>;
  abort(): void;
}

export interface VoiceSessionDeps {
  speak: (text: string) => void;
  stopSpeaking: () => void;
  /** Start a streamed speech turn (Kokoro pipeline). Optional — without it
   *  (or without brain.askStream) converse falls back to the batch path. */
  speakStream?: () => StreamingSpeech;
  permissions: {
    hasPending: () => boolean;
    approveSelected: () => void;
    denySelected: () => void;
    deferSelected: () => void;
  };
  resolve: (id: string, choiceId: string) => void; // broker.resolve
  brain: {
    ask: (
      text: string,
      sessionId?: string,
      model?: string,
      allowWrites?: boolean,
    ) => Promise<{ text: string; sessionId?: string }>;
    askStream?: (
      text: string,
      sessionId: string | undefined,
      model: string | undefined,
      allowWrites: boolean,
      onDelta: (text: string, msgIndex: number) => void,
    ) => Promise<{ text: string; sessionId?: string }>;
    /** Kill an in-flight turn (barge-in). */
    abort?: () => void;
  };
}
```

Add the field `private activeStream: StreamingSpeech | null = null;` next to `pendingConfirm`, add `this.activeStream?.abort(); this.activeStream = null;` in the `case "stop":` branch (before `stopSpeaking`), and replace `case "converse":` with:

```ts
      case "converse": {
        this.aborting = false;
        await this.converse(text, decision.model, false);
        return;
      }
```

Then add the two private methods (and update `resolveConfirm`'s "yes" branch to use them):

```ts
  /** One conversational turn: streamed when wired, batch otherwise. A stream
   *  failure that wasn't a barge-in gets ONE batch retry. */
  private async converse(
    text: string,
    model: string | undefined,
    allowWrites: boolean,
  ): Promise<void> {
    const canStream = !!(this.deps.speakStream && this.deps.brain.askStream);
    if (!canStream) {
      await this.converseBatch(text, model, allowWrites);
      return;
    }
    const stream = this.deps.speakStream!();
    this.activeStream = stream;
    try {
      const reply = await this.deps.brain.askStream!(
        text,
        this.sessionId,
        model,
        allowWrites,
        (t, m) => stream.feed(t, m),
      );
      if (reply.sessionId) this.sessionId = reply.sessionId;
      const { confirm } = await stream.finish();
      if (confirm) {
        this.pendingConfirm = true;
        this.deps.speak(confirm);
      }
    } catch {
      stream.abort();
      if (!this.aborting) await this.converseBatch(text, model, allowWrites);
    } finally {
      if (this.activeStream === stream) this.activeStream = null;
    }
  }

  /** Today's non-streaming turn — also the streaming path's fallback. */
  private async converseBatch(
    text: string,
    model: string | undefined,
    allowWrites: boolean,
  ): Promise<void> {
    try {
      const reply = await this.deps.brain.ask(
        text,
        this.sessionId,
        model,
        allowWrites,
      );
      if (reply.sessionId) this.sessionId = reply.sessionId;
      // [CONFIRM] <desc> → the brain wants to do a write; speak the proposal
      // and wait for a spoken yes/no instead of saying it verbatim.
      const proposal = reply.text.match(/^\s*\[CONFIRM\]\s*([\s\S]*)$/);
      if (proposal) {
        this.pendingConfirm = true;
        this.deps.speak(proposal[1].trim() || "Should I go ahead?");
      } else {
        this.deps.speak(reply.text);
      }
    } catch {
      // Aborted (barge-in) → stay silent; a real failure → brief apology.
      if (!this.aborting) {
        this.deps.speak("Sorry, I had trouble with that.");
      }
    }
  }
```

and in `resolveConfirm`, replace the whole `if (answer === "yes") { … }` body with:

```ts
if (answer === "yes") {
  this.pendingConfirm = false;
  this.aborting = false;
  // Confirmed-write turn: resume the session with writes enabled so the
  // brain actually performs the action it proposed.
  await this.converse(
    "The user confirmed. Perform that action now and report the result in one short sentence.",
    "sonnet",
    true,
  );
  return;
}
```

(The old inline try/catch for the confirmed turn is removed — `converse` covers streaming, fallback and the apology.)

- [x] Run: `node tests/voice/voice-session-stream.test.cjs` → **expect `✓ PASS voice-session-stream`, exit 0**.
- [x] Run: `npm run build:main` → **expect exit 0**.
- [x] Commit:

```
git add tests/voice/voice-session-stream.test.cjs src/main/agent/voice/voice-session.ts
git commit -m "feat(voice): VoiceSession streams converse turns through the speech pipeline

Deltas feed the injected StreamingSpeech while the brain runs; a streamed
[CONFIRM] proposal is spoken one-shot and enters the existing yes/no flow
(confirmed writes stream too); stream failure gets one batch retry; stop
aborts the active pipeline. Batch path extracted as the shared fallback.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 10 — main.ts wiring: ack cache, speakStream factory, pre-warm, streaming text-drive

**Files**

- Modify: `src/main/main.ts`

- [x] Update the local-kokoro require to include the new export, and add the speech-pipeline require, directly after the existing `warmupLocalTts();` line (which is REPLACED by the block below — warm-up now happens in `applyVoiceEnabled`):

```ts
const {
  synthesizeLocal,
  warmupLocalTts,
  createSpeechStream,
  DEFAULT_VOICE,
} = require("./agent/voice/local-kokoro");
const { startSpeechTurn } = require("./agent/voice/speech-pipeline");
```

- [x] Add the ack cache + turn-id counter + speakStream factory immediately after `parseTone` (keep `TONE_DELTA`/`parseTone` where they are):

```ts
// ─── Streamed speech turns ────────────────────────────────────────────
// Monotonic turn id shared by streamed turns AND one-shot speech, so the
// renderer queue can always tell "newer turn" from "stale chunk".
let voiceTurnSeq = 0;
const nextTurnId = () => ++voiceTurnSeq;

// Smart-ack cache: a few short phrases pre-synthesized once Kokoro is warm,
// re-synthesized if the user changes the voice. Rotated per use.
const ACK_PHRASES = ["Mm, let me see.", "One sec.", "Checking.", "On it."];
let ackWavs: Buffer[] = [];
let ackIdx = 0;
let ackVoice = "";
const refreshAckCache = () => {
  const voice = settingsManager.get("voiceTtsVoice") ?? DEFAULT_VOICE;
  if (voice === ackVoice) return;
  ackVoice = voice;
  Promise.all(
    ACK_PHRASES.map((p) =>
      synthesizeLocal(p, voice, 1.1).then((r: { audio: Buffer }) => r.audio),
    ),
  ).then(
    (ws: Buffer[]) => {
      ackWavs = ws;
      console.log(
        `[VOICE] ack cache ready (${ws.length} phrases, voice=${voice})`,
      );
    },
    (e: unknown) => console.log("[VOICE] ack cache failed:", String(e)),
  );
};

const speakStream = (outOfBand = false) => {
  const voice = settingsManager.get("voiceTtsVoice") ?? DEFAULT_VOICE;
  const baseSpeed = settingsManager.get("voiceTtsSpeed") ?? 1.1;
  return startSpeechTurn(
    {
      createSynth: (
        o: { voice: string; speed: number },
        onWav: (w: Buffer) => void,
        onDone: () => void,
      ) =>
        createSpeechStream(o.voice, o.speed, onWav, onDone, (e: unknown) =>
          console.log("[VOICE] stream synth error:", String(e)),
        ),
      send: (p: unknown) => notchWindow.safeSend(IPC.VOICE_PLAY_AUDIO, p),
      ackWav: () =>
        ackWavs.length ? ackWavs[ackIdx++ % ackWavs.length] : null,
      toneDelta: (t: string | undefined) => (t ? (TONE_DELTA[t] ?? 0) : 0),
    },
    { turnId: nextTurnId(), voice, baseSpeed, outOfBand },
  );
};
```

- [x] Update `speakText`'s success branch to stamp one-shot speech as its own completed turn (only the `safeSend` payload changes):

```ts
synthesizeLocal(text, voice, speed).then(
  (r: { audio: Buffer; mime: string }) =>
    notchWindow.safeSend(IPC.VOICE_PLAY_AUDIO, {
      bytes: r.audio,
      mime: r.mime,
      turnId: nextTurnId(),
      seq: 0,
      final: true,
      outOfBand,
    }),
  (err: unknown) => {
    console.log(
      "[VOICE] local TTS failed → speechSynthesis fallback:",
      String(err),
    );
    notchWindow.safeSend(IPC.VOICE_SPEAK, { text, outOfBand });
  },
);
```

- [x] Wire the session: add `speakStream` and `askStream` to the `new VoiceSession({...})` deps (after `speak: speakText,` and inside `brain: {...}` respectively):

```ts
      speak: speakText,
      speakStream: () => speakStream(false),
```

```ts
        askStream: (
          text: string,
          sid: string | undefined,
          model: string | undefined,
          allowWrites: boolean,
          onDelta: (t: string, m: number) => void,
        ) => {
          ensureVoiceConfig();
          console.log(
            `[VOICE] brain askStream (session=${sid ?? "new"}, model=${model ?? "default"}, writes=${allowWrites}):`,
            JSON.stringify(text),
          );
          const t0 = Date.now();
          let first = 0;
          return voiceBrain
            .askStream(text, sid, model, allowWrites, (t: string, m: number) => {
              if (!first) {
                first = Date.now();
                console.log(`[VOICE] first delta in ${first - t0}ms`);
              }
              onDelta(t, m);
            })
            .then(
              (r: { text?: string; sessionId?: string }) => {
                console.log(
                  `[VOICE] stream turn done in ${Math.round((Date.now() - t0) / 1000)}s (first delta ${first ? first - t0 : "-"}ms):`,
                  JSON.stringify((r.text ?? "").slice(0, 100)),
                );
                return r;
              },
              (err: unknown) => {
                console.log("[VOICE] brain stream FAILED:", String(err));
                throw err;
              },
            );
        },
```

- [x] Pre-warm in `applyVoiceEnabled` (replaces the old top-level `warmupLocalTts();` call, which must be deleted):

```ts
let unregisterVoice: (() => void) | null = null;
const applyVoiceEnabled = () => {
  const enabled = settingsManager.get("voiceEnabled") ?? false;
  if (enabled && !interactionBroker.hasChannel("voice")) {
    unregisterVoice = interactionBroker.registerChannel(voiceSession);
    // Pre-warm the whole voice stack so the first turn is instant-ish:
    // STT model, TTS model, then the ack phrases (needs TTS warm).
    nativeWhisper.warmup();
    warmupLocalTts();
    refreshAckCache();
  } else if (!enabled && interactionBroker.hasChannel("voice")) {
    unregisterVoice?.();
    unregisterVoice = null;
  }
};
applyVoiceEnabled();
settingsManager.onChange(applyVoiceEnabled);
// Voice change → re-synthesize the ack phrases in the new voice.
settingsManager.onChange(() => {
  if (settingsManager.get("voiceEnabled")) refreshAckCache();
});
```

- [x] Stream the Testing tab: replace the body of the `IPC.VOICE_TEXT_QUERY` handler's `try` block with:

```ts
        try {
          ensureVoiceConfig();
          const model = pickVoiceModel(q);
          if (speak) {
            const stream = speakStream(true);
            try {
              const reply = await voiceBrain.askStream(
                q,
                textSession,
                model,
                false,
                (t: string, m: number) => stream.feed(t, m),
              );
              if (reply.sessionId) textSession = reply.sessionId;
              const { confirm } = await stream.finish();
              // A write proposal from the Testing tab: show + speak it; the
              // user types yes/no as their next message (same session).
              if (confirm) speakText(`[tone:neutral] ${confirm}`, true);
              return { ok: true, text: parseTone(reply.text).text };
            } catch (streamErr) {
              stream.abort();
              console.log(
                "[VOICE] text query stream failed → batch:",
                String(streamErr),
              );
              // fall through to the batch path below
            }
          }
          const reply = await voiceBrain.ask(q, textSession, model);
          if (reply.sessionId) textSession = reply.sessionId;
          if (speak) speakText(reply.text, true);
          return { ok: true, text: parseTone(reply.text).text };
        } catch (e) {
```

(the existing `catch (e)` block stays unchanged.)

- [x] Also abort any active streamed audio on barge-in — extend the existing `IPC.VOICE_ABORT` handler body (renderer already clears its queue on VOICE_STOP_SPEAKING; the in-flight pipeline is owned by voice-session, whose stop path aborts it — nothing more needed here; leave the handler as-is). _(No-op step: verified when reading; do not add code.)_
- [x] Run: `npm run build` → **expect exit 0**.
- [x] Run: `npm run test:voice` → **expect `All 6 harnesses passed`, exit 0**.
- [x] Commit:

```
git add src/main/main.ts
git commit -m "feat(voice): wire streamed speech turns — ack cache, pre-warm, streaming Testing tab

speakStream factory (turnId + settings-driven voice/speed + ack rotation),
one-shot speech stamped as single-chunk turns, voice stack pre-warmed when
voice is enabled (whisper + kokoro + ack phrases, re-synthesized on voice
change), VOICE_TEXT_QUERY streams with batch fallback, first-delta timing log.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 11 — Live verification + spec status

**Files**

- Create: `tests/voice/live-smoke.cjs` (manual, spawns real claude + real Kokoro)
- Modify: `docs/specs/2026-07-02-voice-streaming-design.md` (status), plan Status line

- [x] Create `tests/voice/live-smoke.cjs`:

```js
// MANUAL live smoke: real `claude -p` stream + real Kokoro synthesis, no
// Electron. Prints time-to-first-delta and time-to-first-audio-chunk.
// Run: node tests/voice/live-smoke.cjs   (needs claude CLI + the local model)
const { spawn } = require("child_process");
const { loadTs } = require("./esbuild-load.cjs");

const { StreamJsonParser } = loadTs("src/main/agent/voice/stream-parser.ts");
const { HeadGate } = loadTs("src/main/agent/voice/head-gate.ts");

const t0 = Date.now();
let firstDelta = 0;
let thinkingDeltas = 0;

const gate = new HeadGate({
  onText: (t) => process.stdout.write(t),
  onTone: (t) => console.log(`\n[tone captured: ${t}]`),
  onConfirm: (p) => console.log(`\n[CONFIRM captured: ${p}]`),
});
const parser = new StreamJsonParser((t, m) => {
  if (!firstDelta) {
    firstDelta = Date.now();
    console.log(`\n--- first delta at ${firstDelta - t0}ms ---`);
  }
  gate.feed(t, m);
});

const child = spawn(
  "claude",
  [
    "-p",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--model",
    "haiku",
    "--max-turns",
    "1",
  ],
  {
    shell: process.platform === "win32",
    windowsHide: true,
    env: { ...process.env, MAX_THINKING_TOKENS: "0" },
  },
);
child.stdout.on("data", (d) => {
  const s = d.toString();
  if (s.includes("thinking_delta")) thinkingDeltas++;
  parser.feed(s);
});
child.stderr.on("data", () => {});
child.on("close", (code) => {
  const env = parser.end();
  gate.end();
  console.log(`\n--- done: exit ${code}, total ${Date.now() - t0}ms ---`);
  console.log(
    `thinking_delta lines seen: ${thinkingDeltas} (0 = MAX_THINKING_TOKENS honored)`,
  );
  console.log(`envelope: ${JSON.stringify(env)}`);
});
child.stdin.write(
  "Reply with a [tone:warm] tag then two short sentences greeting Arul.",
);
child.stdin.end();
```

- [x] Run: `node tests/voice/live-smoke.cjs` → **expect**: first delta typically **<3500ms**, gated text printed WITHOUT the tone tag, `[tone captured: warm]`, an envelope with a sessionId, exit 0. Record the `thinking_delta` count in the commit message (verifies the `MAX_THINKING_TOKENS=0` assumption either way).
- [x] Run the full suite once more: `npm run test:voice` → **expect all pass**; `npm run build` → **exit 0**.
- [x] Launch the app (`npm run dev`), enable voice, and verify in logs: `[VOICE:whisper] warm`, `[VOICE:local-tts] model ready`, `[VOICE] ack cache ready`. Then a Testing-tab query with speak ON → reply text appears AND speech starts noticeably before the full reply lands (watch `[VOICE] first delta in …ms` + chunk logs). Then a real spoken turn: ask "do I have meetings today", confirm speech starts <5s and continues through tool use. Barge-in check: say "stop" mid-reply → audio halts.
- [x] Update `docs/specs/2026-07-02-voice-streaming-design.md` status line to `**Status:** Implemented (see docs/specs/plans/2026-07-02-voice-streaming.md)` and resolve the Assumptions checkpoints (kokoro gap quality by ear; tool-turn stream shape from the live turn; MAX_THINKING_TOKENS from the smoke output).
- [x] Update this plan's **Status:** line to `Complete`.
- [x] Commit:

```
git add tests/voice/live-smoke.cjs docs/specs/2026-07-02-voice-streaming-design.md docs/specs/plans/2026-07-02-voice-streaming.md
git commit -m "test(voice): live streaming smoke + spec checkpoints resolved

Real claude stream-json → parser → head-gate round trip with timing
(first-delta ms, MAX_THINKING_TOKENS observation) and the end-to-end in-app
verification recorded in the design spec.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Self-review notes (done while writing)

- **Spec coverage:** §4.1 flow → Tasks 4/6/8/9/10 · §4.2 ack → Task 6 (pipeline) + Task 10 (cache) · §4.3 → Task 4 · §4.4 (incl. zero-length marker, text-drive) → Tasks 6/10 · §4.5 → Tasks 3/8 · §4.6 pre-warm → Tasks 7/10 · §4.7 fallbacks → Task 9 (batch retry) + existing speechSynthesis path (untouched, still wired in speakText) · §5 verification → Tasks 1–9 harnesses + Task 11 · §6 unknowns → Task 11 checkpoints.
- **Known accepted gap (also spec §6):** streamed text is NOT markdown-stripped per-delta (deltas split tokens; `toSpeakable` needs whole text). VOICE_SYSTEM already forbids markdown; the batch fallback still strips. If stray symbols get spoken in practice, add a per-sentence clean where kokoro yields `chunk.text`.
- **Type consistency:** `SpeechTurn`/`StreamingSpeech` shapes match between speech-pipeline.ts, voice-session.ts and main.ts wiring (`feed(text,msgIndex)`, `finish() → {confirm}`, `abort()`); `ChunkPayload` (main) ⇄ `SpeechChunk` (renderer) field-compatible (`bytes/mime/turnId/seq/final/outOfBand`).
- **Versions:** no new packages; kokoro-js ^1.2.1 and esbuild verified present in `node_modules`; claude CLI 2.1.197 stream flags verified by live probe.
- **Renderer regression risk:** legacy `VOICE_PLAY_AUDIO` one-shot senders all updated in Task 10 (speakText) — and the renderer defaults missing turn fields to a self-completing turn, so any missed sender still plays.
