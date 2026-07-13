# Conversation Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use `drdr-engineering:subagent-driven-development` to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax.

**Goal:** Interrupt Foxy mid-answer with "stop"/"Hey Foxy …", answer its follow-up questions live (mic reopens when it finishes speaking), and keep same-day conversation context across app restarts (spec: `docs/specs/2026-07-10-voice-conversation-mode-design.md`).
**Architecture:** The wake listener tags shipped windows with the renderer voice state; a new pure `routeWakeTranscript` gives command semantics during playback. The shipped `thenRecord` mic-open primitive is set on reply final-markers, confirm proposals and option alerts. `VoiceSession` adopts a settings-persisted, day-scoped session id with a one-shot stale-id retry.
**Tech Stack:** Existing modules only — no new packages. Harness pattern: `tests/voice/*.test.cjs` via `npm run test:voice` (14 harnesses green at start).
**Status:** Complete (Tasks 1-5 committed; Task 6 owner live checks pending)

## File map

| File                                              | Action | Responsibility                                                                 |
| ------------------------------------------------- | ------ | ------------------------------------------------------------------------------ |
| `src/main/agent/voice/wake-route.ts`              | Create | Pure: (transcript, during) → wake action                                       |
| `tests/voice/wake-route.test.cjs`                 | Create | Full routing matrix                                                            |
| `src/main/agent/voice/speech-pipeline.ts`         | Modify | `micAfter` → final marker carries `thenRecord`                                 |
| `src/main/agent/voice/voice-session.ts`           | Modify | follow-up intent, persisted day-scoped session, stale-id retry                 |
| `src/notch-renderer/voice/wake-listener.ts`       | Modify | ship `during` state tag instead of hard pause                                  |
| `src/notch-renderer/notch.tsx` / `src/preload.ts` | Modify | pass-through                                                                   |
| `src/shared/types.ts`                             | Modify | `voiceSessionId`/`voiceSessionDate` settings keys                              |
| `src/main/main.ts`                                | Modify | wiring: speakText/speakStream flags, wake handler routing, session persistence |

## Task 1 — Pure wake router (RED → GREEN)

**Files** — Create: `tests/voice/wake-route.test.cjs`, `src/main/agent/voice/wake-route.ts`

- [x] Create `tests/voice/wake-route.test.cjs`:

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { routeWakeTranscript } = loadTs("src/main/agent/voice/wake-route.ts");

// idle: today's semantics
eq(routeWakeTranscript("hey foxy", "idle"), { kind: "wake" }, "idle bare wake");
eq(
  routeWakeTranscript("hey foxy what's new", "idle"),
  { kind: "ask", text: "what s new" },
  "idle ride-along",
);
eq(
  routeWakeTranscript("random chatter", "idle"),
  { kind: "ignore" },
  "idle noise",
);
eq(
  routeWakeTranscript("stop", "idle"),
  { kind: "ignore" },
  "idle 'stop' is noise (nothing to stop)",
);

// speaking: command semantics
eq(
  routeWakeTranscript("stop", "speaking"),
  { kind: "stop" },
  "stop cuts playback",
);
eq(
  routeWakeTranscript("Stop it.", "speaking"),
  { kind: "stop" },
  "stop variants",
);
eq(
  routeWakeTranscript("hey foxy", "speaking"),
  { kind: "stop-then-mic" },
  "bare wake mid-speech = shut up and listen",
);
eq(
  routeWakeTranscript("hey foxy no tomorrow's meetings", "speaking"),
  { kind: "stop-then-ask", text: "no tomorrow s meetings" },
  "correction mid-speech",
);
eq(
  routeWakeTranscript("and then the quarterly numbers came in", "speaking"),
  { kind: "ignore" },
  "Foxy's own speech (echo) ignored",
);
eq(routeWakeTranscript("", "speaking"), { kind: "ignore" }, "empty ignored");

report("wake-route");
```

- [x] Run `node tests/voice/wake-route.test.cjs` → **expect FAILURE** (module missing).
- [x] Create `src/main/agent/voice/wake-route.ts`:

```ts
import { matchStop } from "./intents";
import { wakeRemainder } from "./wake-matcher";

// Pure routing for a transcribed wake window, given what the renderer was
// doing when it was captured. During playback only whole-utterance commands
// act — Foxy's own voice through the speakers can't match them (echo safety).

export type WakeAction =
  | { kind: "ignore" }
  | { kind: "wake" } // ack + open mic
  | { kind: "ask"; text: string } // ride-along question
  | { kind: "stop" } // cut playback / abort turn
  | { kind: "stop-then-mic" } // barge-in: shut up and listen
  | { kind: "stop-then-ask"; text: string }; // barge-in correction

export function routeWakeTranscript(
  text: string,
  during: "idle" | "speaking",
): WakeAction {
  const remainder = wakeRemainder(text);
  if (during === "speaking") {
    if (matchStop(text)) return { kind: "stop" };
    if (remainder === null) return { kind: "ignore" };
    return remainder
      ? { kind: "stop-then-ask", text: remainder }
      : { kind: "stop-then-mic" };
  }
  if (remainder === null) return { kind: "ignore" };
  return remainder ? { kind: "ask", text: remainder } : { kind: "wake" };
}
```

- [x] Run `node tests/voice/wake-route.test.cjs` → **expect `✓ PASS wake-route`, exit 0**; `npm run build:main` → exit 0.
- [x] Commit:

```
git add tests/voice/wake-route.test.cjs src/main/agent/voice/wake-route.ts
git commit -m "feat(voice): pure wake-transcript router — idle vs during-playback semantics

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

## Task 2 — Pipeline final marker carries thenRecord (RED → GREEN)

**Files** — Modify: `src/main/agent/voice/speech-pipeline.ts`, `tests/voice/speech-pipeline.test.cjs`

- [x] Add to `tests/voice/speech-pipeline.test.cjs` BEFORE its `report(...)` line (mirror the existing scenario style — reuse its `fakeSynthFactory`/`mkDeps` helpers):

```js
// 5. micAfter: the final marker (and ONLY it) carries thenRecord.
{
  const synth = fakeSynthFactory(0);
  const { deps, sent } = mkDeps(synth, 500);
  const turn = startSpeechTurn(deps, {
    turnId: 11,
    voice: "v",
    baseSpeed: 1.1,
    outOfBand: false,
    micAfter: true,
  });
  turn.feed("Shall I prep it?", 0);
  await turn.finish();
  const marker = sent[sent.length - 1];
  ok(marker.final === true && marker.bytes.length === 0, "marker last");
  ok(marker.thenRecord === true, "marker asks the mic to open");
  ok(
    sent.slice(0, -1).every((p) => !p.thenRecord),
    "audio chunks don't",
  );
}

// 6. Without micAfter the marker stays plain (regression).
{
  const synth = fakeSynthFactory(0);
  const { deps, sent } = mkDeps(synth, 500);
  const turn = startSpeechTurn(deps, {
    turnId: 12,
    voice: "v",
    baseSpeed: 1.1,
    outOfBand: false,
  });
  turn.feed("Done.", 0);
  await turn.finish();
  ok(!sent[sent.length - 1].thenRecord, "no follow-up flag by default");
}
```

- [x] Run `node tests/voice/speech-pipeline.test.cjs` → **expect FAILURE** (thenRecord undefined-vs-true assertion).
- [x] Modify `src/main/agent/voice/speech-pipeline.ts` (READ first — formatter may have re-wrapped):
  - `ChunkPayload` gains `thenRecord?: boolean;` after `outOfBand: boolean;`.
  - `SpeechTurnOpts` gains `micAfter?: boolean;`.
  - The `send` helper signature becomes `(bytes: Buffer, final: boolean, thenRecord = false)` and includes `thenRecord` in the payload object.
  - The finish() marker call becomes `send(Buffer.alloc(0), true, opts.micAfter === true);` (audio/ack sends stay 2-arg).
- [x] Run `node tests/voice/speech-pipeline.test.cjs` → **expect PASS**; `npm run build:main` → exit 0.
- [x] Commit:

```
git add src/main/agent/voice/speech-pipeline.ts tests/voice/speech-pipeline.test.cjs
git commit -m "feat(voice): micAfter turns — final marker opens the follow-up mic

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

## Task 3 — VoiceSession: follow-up intent + persisted day-scoped session + stale retry (RED → GREEN)

**Files** — Modify: `src/main/agent/voice/voice-session.ts`, `tests/voice/voice-session-stream.test.cjs`

- [x] Add to `tests/voice/voice-session-stream.test.cjs` BEFORE its `report(...)`:

```js
// 6. Conversational replies request the follow-up mic; persisted session is
//    adopted same-day, saved on reply, and a stale restored id retries fresh.
{
  const store = { id: "old-sess", date: "2026-07-10" };
  const streamCalls = [];
  const askSessions = [];
  let failFirst = true;
  const s6 = new VoiceSession({
    speak: () => {},
    stopSpeaking: () => {},
    speakStream: (oob, followUp) => {
      streamCalls.push([!!oob, !!followUp]);
      return {
        feed: () => {},
        finish: async () => ({ confirm: null }),
        abort: () => {},
      };
    },
    permissions: {
      hasPending: () => false,
      approveSelected: () => {},
      denySelected: () => {},
      deferSelected: () => {},
    },
    resolve: () => {},
    persistedSession: {
      get: () => store,
      set: (id, date) => {
        store.id = id;
        store.date = date;
      },
    },
    today: () => "2026-07-10",
    brain: {
      ask: async () => ({ text: "x" }),
      askStream: async (t, sid, m, w, onDelta) => {
        askSessions.push(sid);
        if (failFirst && sid === "old-sess") {
          failFirst = false;
          throw new Error("stale");
        }
        onDelta("ok", 0);
        return { text: "ok", sessionId: "new-sess" };
      },
      abort: () => {},
    },
  });
  await s6.handleUtterance("what's today");
  eq(askSessions[0], "old-sess", "restored id used first");
  eq(askSessions[1], undefined, "stale id cleared → fresh retry");
  eq(store.id, "new-sess", "new id persisted");
  ok(
    streamCalls.every(([, f]) => f === true),
    "converse turns ask for follow-up mic",
  );
}

// 7. Yesterday's persisted id is NOT adopted.
{
  const asked = [];
  const s7 = new VoiceSession({
    speak: () => {},
    stopSpeaking: () => {},
    speakStream: () => ({
      feed: () => {},
      finish: async () => ({ confirm: null }),
      abort: () => {},
    }),
    permissions: {
      hasPending: () => false,
      approveSelected: () => {},
      denySelected: () => {},
      deferSelected: () => {},
    },
    resolve: () => {},
    persistedSession: {
      get: () => ({ id: "yday", date: "2026-07-09" }),
      set: () => {},
    },
    today: () => "2026-07-10",
    brain: {
      ask: async () => ({ text: "x" }),
      askStream: async (t, sid) => {
        asked.push(sid);
        return { text: "x", sessionId: "s" };
      },
      abort: () => {},
    },
  });
  await s7.handleUtterance("hello there");
  eq(asked[0], undefined, "day-scoped: yesterday's thread not resumed");
}
```

- [x] Run `node tests/voice/voice-session-stream.test.cjs` → **expect FAILURE**.
- [x] Modify `src/main/agent/voice/voice-session.ts` (READ first):
  1. Deps: `speakStream?: (outOfBand?: boolean, followUp?: boolean) => StreamingSpeech;` · `speak: (text: string, outOfBand?: boolean, thenRecord?: boolean) => void;` · add

```ts
  /** Day-scoped persisted conversation id (settings-backed). */
  persistedSession?: {
    get(): { id?: string; date?: string };
    set(id: string, date: string): void;
  };
  /** Injectable local-date (YYYY-MM-DD) for tests. */
  today?: () => string;
```

2. Constructor body (replacing the bare `constructor(...) {}`):

```ts
  constructor(private readonly deps: VoiceSessionDeps) {
    const saved = deps.persistedSession?.get();
    if (saved?.id && saved.date === this.today()) {
      this.sessionId = saved.id;
      this.restoredSession = true;
    }
  }

  private today(): string {
    if (this.deps.today) return this.deps.today();
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
```

with the field `private restoredSession = false;` next to `pendingConfirm`. 3. In `converse`: `const stream = this.deps.speakStream!(this.oobTurn, true);` and after `if (reply.sessionId) this.sessionId = reply.sessionId;` add

```ts
if (reply.sessionId) {
  this.deps.persistedSession?.set(reply.sessionId, this.today());
  this.restoredSession = false;
}
```

(both in `converse` and in `converseBatch` after their sessionId capture). In `converse`'s catch, BEFORE the batch fallback:

```ts
stream.abort();
if (!this.aborting && this.restoredSession) {
  // A dead restored CLI session must not brick the turn — drop it once.
  this.restoredSession = false;
  this.sessionId = undefined;
  await this.converse(text, model, allowWrites);
  return;
}
if (!this.aborting) await this.converseBatch(text, model, allowWrites);
```

4. Follow-up mic on spoken questions: proposal speaks become `this.deps.speak(confirm, this.oobTurn, true);` (streamed CONFIRM), `this.deps.speak(proposal[1].trim() || "Should I go ahead?", this.oobTurn, true);` (batch CONFIRM), and `render()` becomes:

```ts
  render(req: InteractionRequest): void {
    if (req.options && req.options.length) this.active = req;
    // Spoken alerts with options expect a spoken answer — open the mic after.
    this.deps.speak(req.speakable, false, !!(req.options && req.options.length));
  }
```

- [x] Run `node tests/voice/voice-session-stream.test.cjs` → **expect PASS**; `npm run build:main` → exit 0.
- [x] Commit:

```
git add src/main/agent/voice/voice-session.ts tests/voice/voice-session-stream.test.cjs
git commit -m "feat(voice): conversational follow-up intent + day-scoped persistent session

Converse turns request the follow-up mic; CONFIRM proposals and option alerts
open it too. Session id persists via injected store, adopted only same-day,
saved on every reply; a stale restored id retries once fresh.

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

## Task 4 — Renderer: wake listener ships state tag (compile + suite verified)

**Files** — Modify: `src/notch-renderer/voice/wake-listener.ts`, `src/notch-renderer/notch.tsx`, `src/preload.ts`

- [x] `wake-listener.ts` (READ first): replace the deps interface and the snapshot branch:

```ts
    private readonly deps: {
      send: (pcm: Float32Array, during: "idle" | "speaking") => void;
      /** Current voice state — recording/thinking windows are dropped;
       *  speaking windows ship tagged for command-only handling. */
      state: () => string;
    },
```

and in `onaudioprocess`, replace the `if (... === "snapshot" && !this.deps.isPaused())` block body with:

```ts
if (this.gate.feed(rms, frameMs) === "snapshot") {
  const st = this.deps.state();
  if (st === "recording" || st === "thinking") return; // mic busy
  const total = this.ring.reduce((n, c) => n + c.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const c of this.ring) {
    out.set(c, off);
    off += c.length;
  }
  const during = st === "speaking" ? "speaking" : "idle";
  log("snapshot →", (total / 16000).toFixed(1), "s to main", `(${during})`);
  this.deps.send(out, during);
}
```

- [x] `notch.tsx` (READ the wake wiring): the `new WakeListener({...})` deps become:

```ts
wakeListener = new WakeListener({
  send: (pcm: Float32Array, during: "idle" | "speaking") =>
    window.foxy.voiceWakeAudio(pcm, during),
  state: () => voiceStateRef.current,
});
```

- [x] `preload.ts`: `voiceWakeAudio` becomes:

```ts
  voiceWakeAudio: (pcm: Float32Array, during: "idle" | "speaking") =>
    ipcRenderer.send(IPC.VOICE_WAKE_AUDIO, pcm.buffer, during),
```

- [x] Run `npm run build` → exit 0; `npx tsc --noEmit --jsx react-jsx --module esnext --moduleResolution bundler --target ES2022 --lib ES2022,DOM,DOM.Iterable --skipLibCheck --strict src/notch-renderer/notch.tsx` → exit 0.
- [x] Commit:

```
git add src/notch-renderer/voice/wake-listener.ts src/notch-renderer/notch.tsx src/preload.ts
git commit -m "feat(voice): wake listener stays live during playback, tags window state

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

## Task 5 — main.ts wiring (suite-verified)

**Files** — Modify: `src/main/main.ts`, `src/shared/types.ts`

- [x] `src/shared/types.ts`: add to `AppSettings` next to the greeting keys:

```ts
  /** Day-scoped voice conversation id (resumed same-day across restarts). */
  voiceSessionId?: string;
  voiceSessionDate?: string;
```

- [x] `src/main/main.ts` (READ each region first — formatter):
  1. Require: replace the wake-matcher require line with `const { routeWakeTranscript } = require("./agent/voice/wake-route");`
  2. `speakText` gains the flag: `const speakText = (t: string, outOfBand = false, thenRecord = false): void => {` and both `safeSend(IPC.VOICE_PLAY_AUDIO, {...})` payloads in it include `thenRecord,` (success path) — the speechSynthesis fallback stays as-is.
  3. `speakStream` gains follow-up: `const speakStream = (outOfBand = false, followUp = false) => {` and its `startSpeechTurn(..., { turnId: nextTurnId(), voice, baseSpeed, outOfBand, micAfter: followUp })`.
  4. Session deps: `speakStream: (oob = false, followUp = false) => speakStream(oob, followUp),` and add after `resolve:`:

```ts
      persistedSession: {
        get: () => ({
          id: settingsManager.get("voiceSessionId"),
          date: settingsManager.get("voiceSessionDate"),
        }),
        set: (id: string, date: string) => {
          settingsManager.set("voiceSessionId", id);
          settingsManager.set("voiceSessionDate", date);
        },
      },
```

5. Wake handler: replace the body between `const text = (await nativeWhisper.transcribe(pcm)).trim();` and the `} catch` with:

```ts
const during = arguments_during === "speaking" ? "speaking" : "idle";
const action = routeWakeTranscript(text, during);
if (action.kind !== "ignore")
  console.log(`[VOICE] wake(${during}):`, action.kind, JSON.stringify(text));
else if (text)
  console.log("[VOICE] wake miss:", JSON.stringify(text.slice(0, 40)));
switch (action.kind) {
  case "ask":
    void voiceSession.handleUtterance(action.text, { outOfBand: true });
    break;
  case "wake":
    if (wakeAckWav) {
      notchWindow.safeSend(IPC.VOICE_PLAY_AUDIO, {
        bytes: wakeAckWav,
        mime: "audio/wav",
        turnId: nextTurnId(),
        seq: 0,
        final: true,
        outOfBand: true,
        thenRecord: true,
      });
    } else {
      notchWindow.safeSend(IPC.VOICE_TOGGLE, null);
    }
    break;
  case "stop":
    await voiceSession.handleUtterance("stop");
    break;
  case "stop-then-mic":
    await voiceSession.handleUtterance("stop");
    notchWindow.safeSend(IPC.VOICE_TOGGLE, null);
    break;
  case "stop-then-ask":
    await voiceSession.handleUtterance("stop");
    void voiceSession.handleUtterance(action.text, { outOfBand: true });
    break;
}
```

where the handler signature becomes `ipcMain.on(IPC.VOICE_WAKE_AUDIO, async (_e: unknown, data: unknown, arguments_during?: unknown) => {` (rename to taste; keep `wakeInFlight` guard and `toF32` as they are).

- [x] Run `npm run build` → exit 0; `npm run test:voice` → **expect `All 15 harnesses passed`** (wake-route joins the 14).
- [x] Commit:

```
git add src/main/main.ts src/shared/types.ts
git commit -m "feat(voice): conversation mode wiring — barge-in routing, follow-up mic, session persistence

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

## Task 6 — Gate + live checks + docs

- [x] `npm run test:voice` (all 15) + `npm run build` (0 errors) + renderer tsc — quote outputs.
- [x] Live (owner): interrupt a long answer with "stop"; "Hey Foxy no, tomorrow" mid-reply; answer "shall I…?" with bare "yes" in the follow-up window; restart the app and reference "it" same-day. Log chain to watch: `wake(speaking): stop` · `wake ack done → recording` · `auto-endpoint → send`.
- [x] Update spec Status → Implemented (+ checkpoint observations) and this plan's Status → Complete; commit docs.

## Self-review notes

- **Spec coverage:** §2.1 barge-in → Tasks 1, 4, 5 · §2.2 follow-up (replies/proposals/alerts, not Testing/greeting) → Tasks 2, 3, 5 (speakText default `thenRecord=false` keeps greetings/acks/Testing plain) · §2.3 session persistence + day scope + stale retry → Tasks 3, 5 · §4 verification → each task's harness + Task 6 live.
- **Type consistency:** `during: "idle" | "speaking"` (listener → preload → handler → router) · `speakStream(oob, followUp)` (main ⇄ session) · `speak(text, oob, thenRecord)` (session ⇄ speakText) · `SpeechTurnOpts.micAfter` → marker `thenRecord` → controller's shipped `recordAfterTurn`.
- **No new packages;** all APIs are this repo's own shipped modules.
- **Known risk (spec §5):** echo during playback — mitigated by whole-utterance command matching; live checkpoint in Task 6.
