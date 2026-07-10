# Hands-free Voice + Presence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use `drdr-engineering:subagent-driven-development` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Talk to Foxy hands-free (silence auto-endpoint + opt-in "Hey Foxy" wake word) and make Foxy present (auto-start at login + first-unlock-of-day spoken brief) — spec: `docs/specs/2026-07-02-voice-handsfree-presence-design.md`.
**Architecture:** Pure detectors (EndpointDetector, WakeGate, matchWake, composeGreeting) with thin impure shells; renderer wake listener ships RMS-gated 2s windows over `VOICE_WAKE_AUDIO` to the warm whisper worker; main matches, acks "Yes?", then fires the existing `VOICE_TOGGLE`; a GreetingService keyed on `powerMonitor` unlock + launch speaks a local-calendar brief via the out-of-band one-shot path.
**Tech Stack:** Existing stack only — no new packages. Electron 33.4.0 (`powerMonitor` unlock-screen + `setLoginItemSettings` verified in electron.d.ts), warm faster-whisper worker (~1s/2s-window measured), `agentConnectorService.getMeetingsToday()` (connector-service.ts:336), esbuild-CJS harnesses in `tests/voice/`.
**Status:** In progress — Task 7/11 complete

## Verified facts this plan builds on

- Electron 33.4.0 types: `powerMonitor.on("unlock-screen")` (electron.d.ts:9943) and `app.setLoginItemSettings({openAtLogin, path?, args?})` (electron.d.ts:1636/21219).
- `agentConnectorService.getMeetingsToday(): Array<{id, title, startAt}>` — synchronous sqlite, local midnight→+24h.
- Warm whisper: 943ms for a 0.5s window (Task 7 probe); worker persistent + pre-warmed when voice is enabled.
- Recorder frames: ScriptProcessor 4096 samples @16kHz = **256ms/frame** (recorder.ts:28) — endpoint/gate thresholds are multiples of this.
- Renderer capture uses `echoCancellation: true` (recorder.ts:20) — the wake→ack→record sequence relies on it.
- `VOICE_TOGGLE` (main→renderer) already starts/stops a turn; `speakText(text, outOfBand)` + ack cache (`refreshAckCache`) exist in main.ts from Phase 1.
- Harness pattern: `tests/voice/esbuild-load.cjs` (`loadTs/ok/eq/report`) + auto-runner (`npm run test:voice`, currently 8 harnesses).

## File map

| File                                          | Action | Responsibility                                                                             |
| --------------------------------------------- | ------ | ------------------------------------------------------------------------------------------ |
| `src/notch-renderer/voice/endpoint.ts`        | Create | Pure: speech/silence RMS state → "send" verdict                                            |
| `src/notch-renderer/voice/wake-gate.ts`       | Create | Pure: burst/dip RMS gate → "snapshot" verdict + cooldown                                   |
| `src/notch-renderer/voice/wake-listener.ts`   | Create | Impure: persistent capture + ring buffer, gate-driven sends                                |
| `src/main/agent/voice/wake-matcher.ts`        | Create | Pure: transcript → is it "hey foxy"?                                                       |
| `src/main/agent/greeting/compose.ts`          | Create | Pure: (now, meetings, firstOfDay) → greeting text                                          |
| `src/main/agent/greeting/greeting-service.ts` | Create | Impure shell: guards + persistence, deps injected                                          |
| `src/shared/types.ts`                         | Modify | +3 settings, +2 persisted greeting fields, defaults                                        |
| `src/shared/ipc-channels.ts`                  | Modify | +VOICE_WAKE_AUDIO, VOICE_WAKE_STATE, AUTOSTART_GET/SET, AGENT_TEST_GREETING                |
| `src/notch-renderer/voice/recorder.ts`        | Modify | `start(onFrame?)` emits per-frame RMS                                                      |
| `src/notch-renderer/voice/controller.ts`      | Modify | Creates EndpointDetector per recording; auto-send                                          |
| `src/notch-renderer/notch.tsx`                | Modify | Wake listener lifecycle + mic badge                                                        |
| `src/preload.ts`                              | Modify | wake/autostart/test-greeting bridges                                                       |
| `src/main/main.ts`                            | Modify | Wake handler, wake-ack cache, autostart handlers, greeting wiring, lastSpeechAt            |
| `src/usage-panel/panel.tsx`                   | Modify | 3 toggles in Voice tab                                                                     |
| `tests/voice/*.test.cjs`                      | Create | endpoint, wake-gate, wake-matcher, greeting-compose, greeting-service, controller-endpoint |

All commands run from repo root `C:\Users\ArulJothyJ\.gemini\antigravity\scratch\notchy` on branch `foxy-connector`.

---

## Task 1 — EndpointDetector (RED → GREEN)

**Files**

- Create: `tests/voice/endpoint.test.cjs`, `src/notch-renderer/voice/endpoint.ts`

- [x] Create `tests/voice/endpoint.test.cjs`:

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { EndpointDetector, DEFAULT_ENDPOINT } = loadTs(
  "src/notch-renderer/voice/endpoint.ts",
);

const F = 256; // recorder frame ms (4096 samples @ 16kHz)
const SPEECH = 0.05; // above default 0.015 threshold
const QUIET = 0.003;

const drive = (d, frames) => {
  let verdict = "continue";
  for (const rms of frames) verdict = d.feed(rms, F);
  return verdict;
};

// 1. Speech then sustained silence → send (endpoint found).
{
  const d = new EndpointDetector();
  // ~1s speech (4 frames) then 4 quiet frames (1024ms ≥ 900ms silence)
  eq(
    drive(d, [SPEECH, SPEECH, SPEECH, SPEECH, QUIET, QUIET, QUIET]),
    "continue",
    "3 quiet frames (768ms) not yet",
  );
  eq(d.feed(QUIET, F), "send", "4th quiet frame (1024ms) → send");
}

// 2. Silence before any speech never sends (min-speech gate).
{
  const d = new EndpointDetector();
  eq(drive(d, Array(20).fill(QUIET)), "continue", "pure silence keeps waiting");
}

// 3. Short blip (<600ms speech) then silence → still waiting.
{
  const d = new EndpointDetector();
  eq(
    drive(d, [SPEECH, QUIET, QUIET, QUIET, QUIET, QUIET]),
    "continue",
    "256ms blip below minSpeech",
  );
}

// 4. Speech resumes mid-silence → silence run resets.
{
  const d = new EndpointDetector();
  drive(d, [SPEECH, SPEECH, SPEECH]); // 768ms speech ≥ 600
  drive(d, [QUIET, QUIET]); // 512ms silence
  eq(d.feed(SPEECH, F), "continue", "resumed speech resets silence");
  eq(drive(d, [QUIET, QUIET, QUIET]), "continue", "768ms again not enough");
  eq(d.feed(QUIET, F), "send", "silence completes after resume");
}

// 5. Max turn cap → send even while still talking.
{
  const d = new EndpointDetector();
  const frames = Math.ceil(DEFAULT_ENDPOINT.maxTurnMs / F); // 59 frames ≥ 15s
  eq(drive(d, Array(frames).fill(SPEECH)), "send", "15s cap fires");
}

report("endpoint");
```

- [x] Run `node tests/voice/endpoint.test.cjs` → **expect FAILURE** (module missing). Show it.
- [x] Create `src/notch-renderer/voice/endpoint.ts`:

```ts
// Silence auto-endpoint for a recording turn: after enough speech has been
// heard, a sustained silence run means "the user finished — send it". Pure
// math over per-frame RMS; the Recorder computes RMS, the controller acts.

export interface EndpointConfig {
  /** RMS at/above which a frame counts as speech. */
  speechRms: number;
  /** Total speech required before silence can end the turn. */
  minSpeechMs: number;
  /** Continuous silence run that ends the turn. */
  silenceMs: number;
  /** Hard cap — send regardless (mirrors max useful utterance length). */
  maxTurnMs: number;
}

export const DEFAULT_ENDPOINT: EndpointConfig = {
  speechRms: 0.015,
  minSpeechMs: 600,
  silenceMs: 900,
  maxTurnMs: 15000,
};

export type EndpointVerdict = "continue" | "send";

export class EndpointDetector {
  private speechMs = 0;
  private silenceRunMs = 0;
  private totalMs = 0;

  constructor(private readonly cfg: EndpointConfig = DEFAULT_ENDPOINT) {}

  feed(rms: number, frameMs: number): EndpointVerdict {
    this.totalMs += frameMs;
    if (rms >= this.cfg.speechRms) {
      this.speechMs += frameMs;
      this.silenceRunMs = 0;
    } else if (this.speechMs > 0) {
      this.silenceRunMs += frameMs;
    }
    if (this.totalMs >= this.cfg.maxTurnMs) return "send";
    if (
      this.speechMs >= this.cfg.minSpeechMs &&
      this.silenceRunMs >= this.cfg.silenceMs
    ) {
      return "send";
    }
    return "continue";
  }
}
```

- [x] Run `node tests/voice/endpoint.test.cjs` → **expect `✓ PASS endpoint`, exit 0**.
- [x] Run `npm run test:voice` → **expect `All 9 harnesses passed`**.
- [x] Commit:

```
git add tests/voice/endpoint.test.cjs src/notch-renderer/voice/endpoint.ts
git commit -m "feat(voice): silence auto-endpoint detector (pure)

RMS state machine: ≥600ms of speech then a 900ms silence run → send; 15s hard
cap; silence before/under min-speech never fires. Frame-driven (256ms recorder
frames), constants centralized for tuning.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 2 — Wake matcher (RED → GREEN)

**Files**

- Create: `tests/voice/wake-matcher.test.cjs`, `src/main/agent/voice/wake-matcher.ts`

- [x] Create `tests/voice/wake-matcher.test.cjs`:

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { matchWake } = loadTs("src/main/agent/voice/wake-matcher.ts");

const ACCEPT = [
  "hey foxy",
  "Hey Foxy!",
  "hey foxy.",
  "hey foxey",
  "hey foxi",
  "hey foxie",
  "a foxy",
  "hey fox e",
  "heyfoxy",
  "hi foxy",
  "hey foxy are you there", // ≤4 extra words after the phrase
  "hey foxy what's up",
];
const REJECT = [
  "",
  "   ",
  "hey",
  "foxy",
  "hey fox news is on tonight",
  "the fox jumped over",
  "i was telling foxy about it yesterday and then", // not a prefix
  "hey foxy can you check my calendar and tell me about tomorrow", // >4 extra words = a sentence, next turn will catch it
  "you", // whisper's silence hallucination
  "okay so hey foxy appears mid sentence here somewhere", // not a prefix
];

for (const t of ACCEPT) ok(matchWake(t), `accepts ${JSON.stringify(t)}`);
for (const t of REJECT) ok(!matchWake(t), `rejects ${JSON.stringify(t)}`);

report("wake-matcher");
```

- [x] Run `node tests/voice/wake-matcher.test.cjs` → **expect FAILURE**. Show it.
- [x] Create `src/main/agent/voice/wake-matcher.ts`:

```ts
// "Hey Foxy" wake-phrase matcher over whisper transcripts. Pure. Accepts the
// phrase (and its common mishears) as the whole utterance or as a prefix with
// at most a few trailing words ("hey foxy are you there"); anything longer is
// a sentence the normal turn flow should handle, and anything else is noise.

const WAKE_FORMS = [
  "hey foxy",
  "hey foxey",
  "hey foxi",
  "hey foxie",
  "a foxy",
  "hey fox e",
  "heyfoxy",
  "hi foxy",
];

const MAX_TRAILING_WORDS = 4;

export function matchWake(text: string): boolean {
  const t = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return false;
  for (const form of WAKE_FORMS) {
    if (t === form) return true;
    if (t.startsWith(form + " ")) {
      const trailing = t
        .slice(form.length)
        .trim()
        .split(" ")
        .filter(Boolean).length;
      if (trailing <= MAX_TRAILING_WORDS) return true;
    }
  }
  return false;
}
```

- [x] Run `node tests/voice/wake-matcher.test.cjs` → **expect `✓ PASS wake-matcher`, exit 0**.
- [x] Run `npm run build:main` → **expect exit 0**.
- [x] Commit:

```
git add tests/voice/wake-matcher.test.cjs src/main/agent/voice/wake-matcher.ts
git commit -m "feat(voice): 'hey foxy' wake-phrase matcher (pure)

Whole-utterance or prefix match incl. common whisper mishears (foxey/foxi/
'hey fox e'); rejects sentences (>4 trailing words), mid-sentence mentions,
noise and whisper's silence hallucinations.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 3 — WakeGate (RED → GREEN)

**Files**

- Create: `tests/voice/wake-gate.test.cjs`, `src/notch-renderer/voice/wake-gate.ts`

- [x] Create `tests/voice/wake-gate.test.cjs`:

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { WakeGate } = loadTs("src/notch-renderer/voice/wake-gate.ts");

const F = 256;
const SPEECH = 0.05;
const QUIET = 0.003;

const drive = (g, frames) => frames.map((rms) => g.feed(rms, F));

// 1. Speech burst then dip → one snapshot.
{
  const g = new WakeGate();
  const v = drive(g, [SPEECH, SPEECH, QUIET]); // 512ms burst ≥350, 256ms dip ≥250
  eq(v, ["idle", "idle", "snapshot"], "burst+dip snapshots");
}

// 2. Sub-minimum blip then dip → no snapshot (burst resets).
{
  const g = new WakeGate({
    speechRms: 0.015,
    minBurstMs: 350,
    dipMs: 250,
    maxBurstMs: 1200,
    cooldownMs: 2000,
  });
  // one 256ms frame < 350ms min burst
  eq(
    drive(g, [SPEECH, QUIET, QUIET]),
    ["idle", "idle", "idle"],
    "blip discarded",
  );
}

// 3. Long continuous speech hits maxBurst → snapshot without waiting for a dip.
{
  const g = new WakeGate();
  const v = drive(g, [SPEECH, SPEECH, SPEECH, SPEECH, SPEECH]); // 1280ms ≥ 1200
  ok(v.includes("snapshot"), "max burst snapshots");
}

// 4. Cooldown: after a snapshot, immediate speech is ignored until 2s pass.
{
  const g = new WakeGate();
  drive(g, [SPEECH, SPEECH, QUIET]); // snapshot fired
  const during = drive(g, [SPEECH, SPEECH, QUIET, SPEECH, SPEECH]); // 1280ms — inside 2000ms cooldown
  ok(!during.includes("snapshot"), "cooldown suppresses");
  // advance past cooldown with quiet frames, then a fresh burst works
  drive(g, [QUIET, QUIET, QUIET]); // clock now > cooldownUntil
  const after = drive(g, [SPEECH, SPEECH, QUIET]);
  ok(after.includes("snapshot"), "fires again after cooldown");
}

report("wake-gate");
```

- [x] Run `node tests/voice/wake-gate.test.cjs` → **expect FAILURE**. Show it.
- [x] Create `src/notch-renderer/voice/wake-gate.ts`:

```ts
// RMS gate for the always-on wake listener: detect a speech burst that either
// ends in a short dip (word boundary) or runs long enough, then say "snapshot"
// — the listener ships its ring buffer to main for wake matching. A cooldown
// stops chatty rooms from hammering the transcriber. Pure.

export interface WakeGateConfig {
  speechRms: number;
  minBurstMs: number;
  dipMs: number;
  maxBurstMs: number;
  cooldownMs: number;
}

export const DEFAULT_WAKE_GATE: WakeGateConfig = {
  speechRms: 0.015,
  minBurstMs: 350,
  dipMs: 250,
  maxBurstMs: 1200,
  cooldownMs: 2000,
};

export type GateVerdict = "idle" | "snapshot";

export class WakeGate {
  private burstMs = 0;
  private dipMs = 0;
  private clock = 0;
  private cooldownUntil = 0;

  constructor(private readonly cfg: WakeGateConfig = DEFAULT_WAKE_GATE) {}

  feed(rms: number, frameMs: number): GateVerdict {
    this.clock += frameMs;
    if (this.clock < this.cooldownUntil) {
      this.burstMs = 0;
      this.dipMs = 0;
      return "idle";
    }
    if (rms >= this.cfg.speechRms) {
      this.burstMs += frameMs;
      this.dipMs = 0;
      if (this.burstMs >= this.cfg.maxBurstMs) return this.fire();
    } else if (this.burstMs > 0) {
      this.dipMs += frameMs;
      if (this.dipMs >= this.cfg.dipMs) {
        const wasEnough = this.burstMs >= this.cfg.minBurstMs;
        this.burstMs = 0;
        this.dipMs = 0;
        if (wasEnough) return this.fire();
      }
    }
    return "idle";
  }

  private fire(): GateVerdict {
    this.burstMs = 0;
    this.dipMs = 0;
    this.cooldownUntil = this.clock + this.cfg.cooldownMs;
    return "snapshot";
  }
}
```

- [x] Run `node tests/voice/wake-gate.test.cjs` → **expect `✓ PASS wake-gate`, exit 0**.
- [x] Run `npm run test:voice` → **expect `All 11 harnesses passed`** (endpoint + wake-matcher + wake-gate added).
- [x] Commit:

```
git add tests/voice/wake-gate.test.cjs src/notch-renderer/voice/wake-gate.ts
git commit -m "feat(voice): wake-listener RMS gate (pure)

Speech burst ≥350ms ending in a 250ms dip — or running 1.2s — triggers a
snapshot verdict; 2s cooldown between snapshots; sub-minimum blips discarded.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 4 — Greeting composer (RED → GREEN)

**Files**

- Create: `tests/voice/greeting-compose.test.cjs`, `src/main/agent/greeting/compose.ts`

- [x] Create `tests/voice/greeting-compose.test.cjs`:

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { composeGreeting } = loadTs("src/main/agent/greeting/compose.ts");

const at = (h, m = 0) => {
  const d = new Date(2026, 6, 2, h, m); // local 2 Jul 2026
  return d;
};
const mtg = (h, m, title = "Standup") => ({
  title,
  startAt: at(h, m).getTime(),
});

// 1. First of day, morning, meetings ahead → count + first time + offer.
{
  const t = composeGreeting(at(8, 30), [mtg(10, 0), mtg(14, 30)], true);
  ok(t.startsWith("Morning Arul"), `morning prefix (got: ${t})`);
  ok(t.includes("2 meetings"), "meeting count");
  ok(t.includes("10 AM"), `first meeting time (got: ${t})`);
  ok(t.toLowerCase().includes("what's new"), "rundown offer present");
}

// 2. First of day, no meetings → clear-runway phrasing.
{
  const t = composeGreeting(at(9, 0), [], true);
  ok(t.includes("no meetings today"), `clear runway (got: ${t})`);
}

// 3. Afternoon/evening prefixes.
{
  ok(
    composeGreeting(at(13, 0), [], true).startsWith("Afternoon Arul"),
    "afternoon",
  );
  ok(
    composeGreeting(at(19, 0), [], true).startsWith("Evening Arul"),
    "evening",
  );
}

// 4. All meetings already past → count only, no 'first at'.
{
  const t = composeGreeting(at(17, 0), [mtg(9, 0), mtg(11, 0)], true);
  ok(t.includes("2 meetings"), "count still stated");
  ok(
    !t.includes("next at") && !t.match(/first at/i),
    `no next when all past (got: ${t})`,
  );
}

// 5. Mixed past/future → 'next at' the upcoming one.
{
  const t = composeGreeting(at(12, 0), [mtg(9, 0), mtg(15, 30)], true);
  ok(t.includes("next at 3:30 PM"), `next meeting picked (got: ${t})`);
}

// 6. Not first of day → short welcome back, no data, no offer.
{
  const t = composeGreeting(at(15, 0), [mtg(16, 0)], false);
  eq(t, "Welcome back.", "welcome back is minimal");
}

// 7. Singular form.
{
  const t = composeGreeting(at(8, 0), [mtg(9, 15)], true);
  ok(
    t.includes("1 meeting today") && !t.includes("1 meetings"),
    `singular (got: ${t})`,
  );
  ok(t.includes("9:15 AM"), "minutes formatted");
}

report("greeting-compose");
```

- [x] Run `node tests/voice/greeting-compose.test.cjs` → **expect FAILURE**. Show it.
- [x] Create `src/main/agent/greeting/compose.ts`:

```ts
// First-interaction-of-the-day spoken brief, composed from LOCAL data only
// (synced calendar in sqlite) — instant, no LLM call. Pure. The owner's name
// is fixed here until Phase 4 (memory/persona) owns it.

export interface GreetingMeeting {
  title: string | null;
  startAt: number | null;
}

const NAME = "Arul";

function dayPart(now: Date): string {
  const h = now.getHours();
  if (h < 12) return "Morning";
  if (h < 17) return "Afternoon";
  return "Evening";
}

function speakTime(ts: number): string {
  const d = new Date(ts);
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return m === 0
    ? `${h} ${ampm}`
    : `${h}:${String(m).padStart(2, "0")} ${ampm}`;
}

export function composeGreeting(
  now: Date,
  meetings: GreetingMeeting[],
  firstOfDay: boolean,
): string {
  if (!firstOfDay) return "Welcome back.";
  const prefix = `${dayPart(now)} ${NAME}`;
  const offer = " Say hey Foxy, what's new, for the full rundown.";
  const timed = meetings.filter((m) => typeof m.startAt === "number");
  if (timed.length === 0) {
    return `${prefix} — no meetings today, clear runway.${offer}`;
  }
  const n = timed.length;
  const noun = n === 1 ? "meeting" : "meetings";
  const upcoming = timed
    .filter((m) => (m.startAt as number) >= now.getTime())
    .sort((a, b) => (a.startAt as number) - (b.startAt as number))[0];
  if (!upcoming) {
    return `${prefix} — you had ${n} ${noun} today, all done.${offer}`;
  }
  const label = now.getTime() < (timed[0].startAt as number) ? "first" : "next";
  return `${prefix} — you have ${n} ${noun} today, ${label} at ${speakTime(
    upcoming.startAt as number,
  )}.${offer}`;
}
```

- [x] Run `node tests/voice/greeting-compose.test.cjs` → **expect `✓ PASS greeting-compose`, exit 0**.
- [x] Run `npm run build:main` → **expect exit 0**.
- [x] Commit:

```
git add tests/voice/greeting-compose.test.cjs src/main/agent/greeting/compose.ts
git commit -m "feat(voice): first-of-day greeting composer (pure, local data)

Morning/afternoon/evening prefix, 0/1/N meeting phrasing, first-vs-next
upcoming time, all-done day, rundown offer; 'Welcome back.' otherwise.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 5 — Settings + IPC constants (declaration-only)

**Files**

- Modify: `src/shared/types.ts`, `src/shared/ipc-channels.ts`

These are pure declarations (no logic) — behavior is covered by the consumer harnesses in Tasks 6-9 and the full build.

- [x] In `src/shared/types.ts`, inside `AppSettings` after `voiceTtsSpeed?: number;`, add:

```ts
  /** Always-listening "Hey Foxy" wake word (opt-in; mic badge shows when live). */
  voiceWakeEnabled?: boolean;
  /** Speak a brief on the day's first unlock/login (inert unless voiceEnabled). */
  greetingEnabled?: boolean;
  /** Start Foxy at Windows login. */
  autoStartEnabled?: boolean;
  /** Last day (local YYYY-MM-DD) a first-of-day greeting was spoken. */
  lastGreetingDate?: string;
  /** Epoch ms of the last greeting of any kind (throttle). */
  lastGreetingAt?: number;
```

- [x] In `DEFAULT_SETTINGS` after `voiceTtsSpeed: 1.1,`, add:

```ts
  voiceWakeEnabled: false,
  greetingEnabled: true,
  autoStartEnabled: false,
```

(`lastGreetingDate`/`lastGreetingAt` stay undefined by default.)

- [x] In `src/shared/ipc-channels.ts`, after the `VOICE_TEXT_QUERY` line, add:

```ts
  VOICE_WAKE_AUDIO: "voice:wake-audio", // renderer → main (2s PCM window for wake matching)
  VOICE_WAKE_STATE: "voice:wake-state", // main → renderer (wake listening on/off → mic badge)
  AUTOSTART_GET: "autostart:get", // renderer → main (OS login-item truth)
  AUTOSTART_SET: "autostart:set", // renderer → main (toggle start-at-login)
  AGENT_TEST_GREETING: "agent:test-greeting", // renderer → main (debug: fire greeting)
```

- [x] Run `npm run build` → **expect exit 0**. Run `npm run test:voice` → **expect `All 11 harnesses passed`**.
- [x] Commit:

```
git add src/shared/types.ts src/shared/ipc-channels.ts
git commit -m "feat(voice): settings + IPC declarations for wake word, greeting, autostart

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 6 — Recorder RMS + controller auto-endpoint (RED → GREEN)

**Files**

- Create: `tests/voice/controller-endpoint.test.cjs`
- Modify: `src/notch-renderer/voice/recorder.ts`, `src/notch-renderer/voice/controller.ts`

- [x] Create `tests/voice/controller-endpoint.test.cjs`:

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceController } = loadTs("src/notch-renderer/voice/controller.ts");

const F = 256;
const SPEECH = 0.05;
const QUIET = 0.003;

function mk() {
  const calls = { sent: [], started: 0 };
  let onFrame = null;
  const c = new VoiceController({
    recorder: {
      start: async (cb) => {
        calls.started++;
        onFrame = cb;
      },
      stop: () => new Float32Array([0.1, 0.2]),
    },
    tts: { speak: () => {}, playChunk: () => {}, cancel: () => {} },
    sendAudio: (pcm) => calls.sent.push(pcm.length),
    abort: () => {},
    setState: () => {},
  });
  return { c, calls, frame: (rms) => onFrame && onFrame(rms, F) };
}

(async () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  // 1. Speech then sustained silence → auto-send without a second tap.
  {
    const { c, calls, frame } = mk();
    c.toggle(); // start recording
    await tick(); // let start() resolve so onFrame is wired
    eq(c.getState(), "recording", "recording after tap");
    for (let i = 0; i < 4; i++) frame(SPEECH); // ~1s speech
    for (let i = 0; i < 4; i++) frame(QUIET); // ~1s silence ≥ 900ms
    eq(c.getState(), "thinking", "auto-endpoint sent the turn");
    eq(calls.sent.length, 1, "audio sent once");
  }

  // 2. Frames arriving after the send are ignored (no double-send).
  {
    const { c, calls, frame } = mk();
    c.toggle();
    await tick();
    for (let i = 0; i < 4; i++) frame(SPEECH);
    for (let i = 0; i < 4; i++) frame(QUIET);
    for (let i = 0; i < 6; i++) frame(QUIET); // stragglers
    eq(calls.sent.length, 1, "still exactly one send");
  }

  // 3. Manual second tap still works before the endpoint fires.
  {
    const { c, calls, frame } = mk();
    c.toggle();
    await tick();
    frame(SPEECH);
    c.toggle(); // manual stop wins
    eq(c.getState(), "thinking", "manual stop sent");
    eq(calls.sent.length, 1, "one send");
  }

  // 4. Silence-only recording: endpoint never fires (min-speech gate) until cap.
  {
    const { c, calls, frame } = mk();
    c.toggle();
    await tick();
    for (let i = 0; i < 10; i++) frame(QUIET); // 2.5s of nothing
    eq(c.getState(), "recording", "still recording through silence");
    eq(calls.sent.length, 0, "nothing sent yet");
  }

  report("controller-endpoint");
})();
```

- [x] Run `node tests/voice/controller-endpoint.test.cjs` → **expect FAILURE** (start() takes no callback; no endpoint). Show it.
- [x] Modify `src/notch-renderer/voice/recorder.ts` — change `start()` to accept the frame callback and compute RMS (READ the file first; the `onaudioprocess` body changes):

```ts
  async start(
    onFrame?: (rms: number, frameMs: number) => void,
  ): Promise<void> {
    this.chunks = [];
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
    // 16 kHz context — Chromium resamples the mic for us, exactly what Whisper wants.
    this.ctx = new AudioContext({ sampleRate: 16000 });
    const src = this.ctx.createMediaStreamSource(this.stream);
    // ScriptProcessor is deprecated but dependency-free and works in Electron.
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    this.node.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0);
      // Copy — the underlying buffer is reused by the audio thread.
      this.chunks.push(new Float32Array(data));
      if (onFrame) {
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        onFrame(Math.sqrt(sum / data.length), (data.length / 16000) * 1000);
      }
    };
    // Route through a muted gain so onaudioprocess fires WITHOUT echoing the
    // mic back to the speakers.
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    src.connect(this.node);
    this.node.connect(mute);
    mute.connect(this.ctx.destination);
    log("recording @", this.ctx.sampleRate, "Hz");
  }
```

- [x] Modify `src/notch-renderer/voice/controller.ts` (READ IT FIRST):
  - Add import at top: `import { EndpointDetector } from "./endpoint";`
  - Change the deps type: `recorder: { start: (onFrame?: (rms: number, frameMs: number) => void) => Promise<void>; stop: () => Float32Array };`
  - Replace the `toggle()` idle branch with:

```ts
    if (this.state === "idle") {
      this.set("recording");
      const endpoint = new EndpointDetector();
      void this.deps.recorder
        .start((rms, frameMs) => {
          if (this.state !== "recording") return; // sent/cancelled — ignore stragglers
          if (endpoint.feed(rms, frameMs) === "send") {
            log("auto-endpoint → send");
            this.toggle(); // same path as the second tap
          }
        })
        .catch((e) => {
          log("recorder start failed → idle:", e);
          this.set("idle");
        });
    } else if (this.state === "recording") {
```

(rest of `toggle()` unchanged.)

- [x] Run `node tests/voice/controller-endpoint.test.cjs` → **expect `✓ PASS controller-endpoint`, exit 0**.
- [x] Run `node tests/voice/controller-chunks.test.cjs` → **expect still `✓ PASS`** (regression).
- [x] Run `npm run test:voice` → **expect `All 12 harnesses passed`**; `npm run build:mascot` → exit 0; `npx tsc --noEmit --jsx react-jsx --module esnext --moduleResolution bundler --target ES2022 --lib ES2022,DOM,DOM.Iterable --skipLibCheck --strict src/notch-renderer/notch.tsx` → exit 0.
- [x] Commit:

```
git add tests/voice/controller-endpoint.test.cjs src/notch-renderer/voice/recorder.ts src/notch-renderer/voice/controller.ts
git commit -m "feat(voice): hands-free auto-endpoint — recorder RMS frames drive the send

Recorder.start(onFrame) emits per-frame RMS (256ms frames); the controller
runs an EndpointDetector per recording and fires the existing stop+send path
on sustained silence. Manual tap still wins; stragglers after send ignored.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 7 — Wake listener (renderer) + notch wiring + preload

**Files**

- Create: `src/notch-renderer/voice/wake-listener.ts`
- Modify: `src/notch-renderer/notch.tsx`, `src/preload.ts`

The gate logic is already harnessed (Task 3); the listener is a thin audio shell (verified live in Task 11). Wiring compiles under the strict tsc check.

- [x] Create `src/notch-renderer/voice/wake-listener.ts`:

```ts
import { WakeGate } from "./wake-gate";

const log = (...a: unknown[]) => console.log("[VOICE:wake]", ...a);

/** Always-on (opt-in) wake capture: quiet 16kHz mic tap with a ~2s ring
 *  buffer. The WakeGate watches per-frame RMS; on a speech burst it ships the
 *  ring to main for whisper wake-matching. Paused (capture live, sends
 *  dropped) while a voice turn is active. */
export class WakeListener {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: ScriptProcessorNode | null = null;
  private ring: Float32Array[] = [];
  private gate = new WakeGate();
  private running = false;

  constructor(
    private readonly deps: {
      send: (pcm: Float32Array) => void;
      /** true → drop sends (a turn is recording/thinking/speaking). */
      isPaused: () => boolean;
    },
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.ring = [];
    this.gate = new WakeGate();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
    this.ctx = new AudioContext({ sampleRate: 16000 });
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    this.node.onaudioprocess = (e) => {
      const data = e.inputBuffer.getChannelData(0);
      this.ring.push(new Float32Array(data));
      if (this.ring.length > 8) this.ring.shift(); // 8×256ms ≈ 2.0s
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      const frameMs = (data.length / 16000) * 1000;
      if (
        this.gate.feed(rms, frameMs) === "snapshot" &&
        !this.deps.isPaused()
      ) {
        const total = this.ring.reduce((n, c) => n + c.length, 0);
        const out = new Float32Array(total);
        let off = 0;
        for (const c of this.ring) {
          out.set(c, off);
          off += c.length;
        }
        log("snapshot →", (total / 16000).toFixed(1), "s to main");
        this.deps.send(out);
      }
    };
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    src.connect(this.node);
    this.node.connect(mute);
    mute.connect(this.ctx.destination);
    log("listening (wake word armed)");
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    try {
      if (this.node) this.node.onaudioprocess = null;
      this.node?.disconnect();
      this.stream?.getTracks().forEach((t) => t.stop());
      void this.ctx?.close();
    } catch {
      /* best effort */
    }
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.ring = [];
    log("stopped");
  }
}
```

- [x] Modify `src/preload.ts` — after the `voiceTextQuery` entry, add:

```ts
  // Wake word ("hey foxy") + presence
  voiceWakeAudio: (pcm: Float32Array) =>
    ipcRenderer.send(IPC.VOICE_WAKE_AUDIO, pcm.buffer),
  onVoiceWakeState: (fn: (listening: boolean) => void) => {
    const handler = (_e: any, listening: boolean) => fn(listening);
    ipcRenderer.on(IPC.VOICE_WAKE_STATE, handler);
    return () => ipcRenderer.removeListener(IPC.VOICE_WAKE_STATE, handler);
  },
  autostartGet: () => ipcRenderer.invoke(IPC.AUTOSTART_GET),
  autostartSet: (enabled: boolean) =>
    ipcRenderer.invoke(IPC.AUTOSTART_SET, enabled),
  testGreeting: () => ipcRenderer.invoke(IPC.AGENT_TEST_GREETING),
```

- [x] Modify `src/notch-renderer/notch.tsx` (READ the voice wiring region — search `ensureVoice` — first):
  - Add state next to `voiceState`: `const [wakeListening, setWakeListening] = useState(false);`
  - Add a ref for pause checks: `const voiceStateRef = useRef<VoiceState>("idle");` and in the existing `setVoiceState` dep of the controller (`setState: (s: VoiceState) => setVoiceState(s)`), also set the ref: `setState: (s: VoiceState) => { voiceStateRef.current = s; setVoiceState(s); },`
  - Inside the same `useEffect` that wires voice, add the wake lifecycle (after the `unsubVPlay` block):

```ts
// Wake word lifecycle: main broadcasts whether listening should be on
// (voiceEnabled && voiceWakeEnabled). The listener is created lazily.
let wakeListener: import("./voice/wake-listener").WakeListener | null = null;
const unsubWake = window.foxy.onVoiceWakeState((listening: boolean) => {
  void (async () => {
    if (listening && !wakeListener) {
      const { WakeListener } = await import("./voice/wake-listener");
      wakeListener = new WakeListener({
        send: (pcm: Float32Array) => window.foxy.voiceWakeAudio(pcm),
        isPaused: () => voiceStateRef.current !== "idle",
      });
    }
    if (listening) {
      await wakeListener!
        .start()
        .catch((e: unknown) => console.log("[VOICE:wake] start failed:", e));
      setWakeListening(wakeListener!.isRunning());
    } else {
      wakeListener?.stop();
      setWakeListening(false);
    }
  })();
});
```

- In the effect's cleanup (`return () => { ... }`), add `unsubWake(); wakeListener?.stop();` alongside the existing unsubs.
- Add the mic badge to the JSX next to the existing voice-state badge (find it: `grep -n "voiceState" src/notch-renderer/notch.tsx` — the indicator that renders when `voiceState !== "idle"`), as a sibling element:

```tsx
{
  wakeListening && voiceState === "idle" && (
    <div
      title="Wake word armed — say 'Hey Foxy'"
      style={{
        position: "absolute",
        top: 2,
        right: 2,
        fontSize: 9,
        opacity: 0.8,
      }}
    >
      {"\u{1F399}"}
    </div>
  );
}
```

(Exact placement: inside the same positioned container as the voice-state badge; match its styling conventions on sight.)

- [x] Run `npm run build` → exit 0; `npx tsc --noEmit --jsx react-jsx --module esnext --moduleResolution bundler --target ES2022 --lib ES2022,DOM,DOM.Iterable --skipLibCheck --strict src/notch-renderer/notch.tsx` → exit 0; `npm run test:voice` → all pass.
- [x] Commit:

```
git add src/notch-renderer/voice/wake-listener.ts src/notch-renderer/notch.tsx src/preload.ts
git commit -m "feat(voice): renderer wake listener — gated 2s windows + mic badge

Opt-in always-on capture with a 2s ring buffer; WakeGate bursts ship the ring
to main over VOICE_WAKE_AUDIO; paused while a turn is active; lifecycle driven
by main's VOICE_WAKE_STATE broadcast; badge shows while armed.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 8 — Main: wake handler + wake-state broadcast + "Yes?" ack

**Files**

- Modify: `src/main/main.ts`

- [ ] READ the voice block of `src/main/main.ts` first (the Phase-1 streamed-speech region). Then:
- [ ] Add the wake-matcher require next to the pickVoiceModel require: `const { matchWake } = require("./agent/voice/wake-matcher");`
- [ ] In `refreshAckCache`, add a wake ack alongside the phrase cache. Replace the `Promise.all(...)` block body so it ALSO fills a `wakeAckWav`:

```ts
let wakeAckWav: Buffer | null = null;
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
  synthesizeLocal("Yes?", voice, 1.1).then(
    (r: { audio: Buffer }) => {
      wakeAckWav = r.audio;
    },
    (e: unknown) => console.log("[VOICE] wake ack synth failed:", String(e)),
  );
};
```

(`let wakeAckWav` goes right above the function, next to `ackWavs`.)

- [ ] Extract the PCM coercion used by `IPC.VOICE_AUDIO` into a shared helper placed just above that handler, and make BOTH handlers use it:

```ts
const toF32 = (data: unknown): Float32Array =>
  data instanceof Float32Array
    ? data
    : ArrayBuffer.isView(data)
      ? new Float32Array(
          (data as ArrayBufferView).buffer,
          (data as ArrayBufferView).byteOffset,
          Math.floor((data as ArrayBufferView).byteLength / 4),
        )
      : new Float32Array(data as ArrayBuffer);
```

(In the existing `VOICE_AUDIO` handler, replace the inline ternary with `const pcm = toF32(data);` — behavior identical.)

- [ ] Add the wake handler after the `VOICE_AUDIO` handler:

```ts
// Wake word: a gated ~2s window from the always-on listener. Transcribe on
// the warm worker; if it's "hey foxy", ack ("Yes?") then start a normal
// turn — the 700ms delay lets the ack finish; echoCancellation keeps its
// tail out of the new recording.
let wakeInFlight = false;
ipcMain.on(IPC.VOICE_WAKE_AUDIO, async (_e: unknown, data: unknown) => {
  if (wakeInFlight) return;
  wakeInFlight = true;
  try {
    const pcm = toF32(data);
    const text = (await nativeWhisper.transcribe(pcm)).trim();
    if (matchWake(text)) {
      console.log("[VOICE] wake matched:", JSON.stringify(text));
      if (wakeAckWav) {
        notchWindow.safeSend(IPC.VOICE_PLAY_AUDIO, {
          bytes: wakeAckWav,
          mime: "audio/wav",
          turnId: nextTurnId(),
          seq: 0,
          final: true,
          outOfBand: true,
        });
      }
      setTimeout(() => notchWindow.safeSend(IPC.VOICE_TOGGLE, null), 700);
    } else if (text) {
      console.log("[VOICE] wake miss:", JSON.stringify(text.slice(0, 40)));
    }
  } catch (e) {
    console.log("[VOICE] wake transcribe failed:", String(e));
  } finally {
    wakeInFlight = false;
  }
});
```

- [ ] Broadcast the wake state so the renderer starts/stops its listener. Add after `applyVoiceEnabled()` + its onChange registrations:

```ts
// Tell the renderer whether the wake mic should be live (used for the
// listener lifecycle AND the badge). Re-broadcast on any settings change
// and on renderer recreate (it re-pulls via the same broadcast).
const broadcastWakeState = () => {
  const listening =
    (settingsManager.get("voiceEnabled") ?? false) &&
    (settingsManager.get("voiceWakeEnabled") ?? false);
  notchWindow.safeSend(IPC.VOICE_WAKE_STATE, listening);
};
broadcastWakeState();
settingsManager.onChange(broadcastWakeState);
```

ALSO: the notch window is destroyed/recreated on resize — the broadcast must re-fire when the window reloads. Find where main re-sends state on renderer mount (the `INTERACTION_GET_ACTIVE` handle / `did-finish-load` pattern): add `broadcastWakeState()` inside the existing `mascot.webContents.on("did-finish-load", ...)` listener if one exists (`grep -n "did-finish-load" src/main/main.ts`); if none exists, add one right after `const mascot = notchWindow.create();`:

```ts
mascot.webContents.on("did-finish-load", () => broadcastWakeState());
```

(If `broadcastWakeState` is declared later in the file than this line, register the listener where broadcastWakeState is defined instead: `notchWindow.getWindow()?.webContents.on("did-finish-load", () => broadcastWakeState());` — placement must satisfy TS use-before-declaration.)

- [ ] Run `npm run build:main` → exit 0; `npm run test:voice` → all pass.
- [ ] Commit:

```
git add src/main/main.ts
git commit -m "feat(voice): main wake handler — warm-whisper match, 'Yes?' ack, turn start

Gated wake windows transcribe on the persistent worker; matchWake → cached
'Yes?' ack chunk then VOICE_TOGGLE after 700ms; single-flight guard; wake
state (voiceEnabled && voiceWakeEnabled) broadcast on settings change and
renderer reload; shared toF32 PCM coercion.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 9 — Greeting service (RED → GREEN) + main wiring + autostart

**Files**

- Create: `tests/voice/greeting-service.test.cjs`, `src/main/agent/greeting/greeting-service.ts`
- Modify: `src/main/main.ts`

- [ ] Create `tests/voice/greeting-service.test.cjs`:

```js
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { GreetingService } = loadTs(
  "src/main/agent/greeting/greeting-service.ts",
);

function mk({
  enabled = true,
  busy = false,
  date = "2026-07-02",
  nowMs = new Date(2026, 6, 2, 8, 30).getTime(),
  state = {},
} = {}) {
  const calls = { spoken: [], saved: [] };
  const svc = new GreetingService({
    isEnabled: () => enabled,
    isBusy: () => busy,
    meetingsToday: () => [
      { title: "Standup", startAt: new Date(2026, 6, 2, 10, 0).getTime() },
    ],
    speak: (t) => calls.spoken.push(t),
    getState: () => state,
    setState: (s) => {
      calls.saved.push(s);
      Object.assign(state, s);
    },
    now: () => new Date(nowMs),
  });
  return { svc, calls, state };
}

// 1. First interaction of the day → full brief spoken + state persisted.
{
  const { svc, calls } = mk();
  svc.onWake();
  eq(calls.spoken.length, 1, "one greeting");
  ok(
    calls.spoken[0].includes("1 meeting today"),
    `brief content (got: ${calls.spoken[0]})`,
  );
  eq(calls.saved[0].lastGreetingDate, "2026-07-02", "date persisted");
}

// 2. Second wake same day (past throttle) → 'Welcome back.'
{
  const { svc, calls, state } = mk();
  svc.onWake();
  state.lastGreetingAt = Date.now() - 6 * 60_000; // pretend 6 min passed
  svc.onWake();
  eq(calls.spoken[1], "Welcome back.", "welcome back on later unlock");
}

// 3. Throttle: a wake <5 min after the last greeting says nothing.
{
  const { svc, calls, state } = mk();
  svc.onWake();
  // lastGreetingAt was just persisted as 'now' — immediate second wake
  svc.onWake();
  eq(calls.spoken.length, 1, "throttled repeat is silent");
}

// 4. Disabled → silent.
{
  const { svc, calls } = mk({ enabled: false });
  svc.onWake();
  eq(calls.spoken.length, 0, "disabled speaks nothing");
}

// 5. Busy (brain turn / recent speech) → silent, and nothing persisted.
{
  const { svc, calls } = mk({ busy: true });
  svc.onWake();
  eq(calls.spoken.length, 0, "busy speaks nothing");
  eq(calls.saved.length, 0, "busy persists nothing");
}

// 6. Debug ignoreThrottle → speaks even inside the 5-min window.
{
  const { svc, calls } = mk();
  svc.onWake();
  svc.onWake({ ignoreThrottle: true });
  eq(calls.spoken.length, 2, "debug bypasses throttle");
}

report("greeting-service");
```

- [ ] Run `node tests/voice/greeting-service.test.cjs` → **expect FAILURE**. Show it.
- [ ] Create `src/main/agent/greeting/greeting-service.ts`:

```ts
import { composeGreeting, GreetingMeeting } from "./compose";

// Presence: speak a brief on the day's first unlock/login, a short welcome
// back after that. All effects injected; guards: enabled, not busy, ≥5 min
// since the last greeting. Impure shell over the pure composer.

export interface GreetingDeps {
  /** voiceEnabled && greetingEnabled */
  isEnabled(): boolean;
  /** A brain turn is in flight or speech went out in the last ~10s. */
  isBusy(): boolean;
  meetingsToday(): GreetingMeeting[];
  /** One-shot spoken output (outOfBand — the notch controller is idle). */
  speak(text: string): void;
  getState(): { lastGreetingDate?: string; lastGreetingAt?: number };
  setState(s: { lastGreetingDate: string; lastGreetingAt: number }): void;
  now(): Date;
}

const THROTTLE_MS = 5 * 60_000;

const localDate = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;

export class GreetingService {
  constructor(private readonly deps: GreetingDeps) {}

  /** Call on app launch and on every screen unlock. */
  onWake(opts?: { ignoreThrottle?: boolean }): void {
    if (!this.deps.isEnabled() || this.deps.isBusy()) return;
    const now = this.deps.now();
    const { lastGreetingDate, lastGreetingAt } = this.deps.getState();
    if (
      !opts?.ignoreThrottle &&
      typeof lastGreetingAt === "number" &&
      now.getTime() - lastGreetingAt < THROTTLE_MS
    ) {
      return;
    }
    const today = localDate(now);
    const firstOfDay = lastGreetingDate !== today;
    const text = composeGreeting(now, this.deps.meetingsToday(), firstOfDay);
    this.deps.speak(text);
    this.deps.setState({
      lastGreetingDate: today,
      lastGreetingAt: now.getTime(),
    });
  }
}
```

- [ ] Run `node tests/voice/greeting-service.test.cjs` → **expect `✓ PASS greeting-service`, exit 0**.
- [ ] Wire it in `src/main/main.ts` (READ the region first). Inside the voice try-block, AFTER the wake-state broadcast block from Task 8:
  1. Stamp speech time — in the `speakStream` factory's `send:` dep and in `speakText`'s success `safeSend`, record the moment. Add near `nextTurnId`:

```ts
let lastSpeechAt = 0;
```

In `speakStream`'s deps: `send: (p: unknown) => { lastSpeechAt = Date.now(); notchWindow.safeSend(IPC.VOICE_PLAY_AUDIO, p); },`
In `speakText`: add `lastSpeechAt = Date.now();` as the first line of the `.then` success callback (before the safeSend). 2. Add a `busy()` accessor to the brain — in `src/main/agent/voice/brain.ts`, add to `VoiceBrain`:

```ts
  /** A turn is currently in flight (used to suppress greetings mid-turn). */
  busy(): boolean {
    return this.child != null;
  }
```

3. Construct + subscribe the service (after the broadcast block):

```ts
const { GreetingService } = require("./agent/greeting/greeting-service");
const greetingService = new GreetingService({
  isEnabled: () =>
    (settingsManager.get("voiceEnabled") ?? false) &&
    (settingsManager.get("greetingEnabled") ?? true),
  isBusy: () => voiceBrain.busy() || Date.now() - lastSpeechAt < 10_000,
  meetingsToday: () => agentConnectorService.getMeetingsToday(),
  speak: (t: string) => speakText(t, true), // outOfBand: notch is idle
  getState: () => ({
    lastGreetingDate: settingsManager.get("lastGreetingDate"),
    lastGreetingAt: settingsManager.get("lastGreetingAt"),
  }),
  setState: (s: { lastGreetingDate: string; lastGreetingAt: number }) => {
    settingsManager.set("lastGreetingDate", s.lastGreetingDate);
    settingsManager.set("lastGreetingAt", s.lastGreetingAt);
  },
  now: () => new Date(),
});
// Launch counts as the day's first unlock; then every screen unlock.
setTimeout(() => greetingService.onWake(), 4000); // let TTS warm first
powerMonitor.on("unlock-screen", () => greetingService.onWake());
// Debug: Testing tab / devtools can fire the greeting on demand.
ipcMain.handle(IPC.AGENT_TEST_GREETING, () => {
  greetingService.onWake({ ignoreThrottle: true });
  return { ok: true };
});
```

(`agentConnectorService` is already imported in main.ts for the connector IPC handlers — verify with `grep -n "agentConnectorService" src/main/main.ts`; if it's imported under a different name, use that name.) 4. Autostart handlers — same region:

```ts
ipcMain.handle(IPC.AUTOSTART_GET, () => ({
  enabled: app.getLoginItemSettings().openAtLogin,
}));
ipcMain.handle(IPC.AUTOSTART_SET, (_e: unknown, enabled: boolean) => {
  // Dev (unpackaged) must point the login item at electron.exe + app path.
  app.setLoginItemSettings(
    app.isPackaged
      ? { openAtLogin: !!enabled }
      : {
          openAtLogin: !!enabled,
          path: process.execPath,
          args: [path.resolve(app.getAppPath())],
        },
  );
  settingsManager.set("autoStartEnabled", !!enabled);
  return { enabled: app.getLoginItemSettings().openAtLogin };
});
```

- [ ] Run `npm run build:main` → exit 0; `npm run test:voice` → **expect `All 14 harnesses passed`** (endpoint, wake-gate, wake-matcher, greeting-compose, greeting-service, controller-endpoint added across tasks).
- [ ] Commit:

```
git add tests/voice/greeting-service.test.cjs src/main/agent/greeting/greeting-service.ts src/main/agent/voice/brain.ts src/main/main.ts
git commit -m "feat(voice): unlock/login greeting service + start-at-login handlers

First interaction of the local day speaks the composed brief (local calendar,
no LLM); later unlocks say 'Welcome back.'; 5-min throttle; suppressed while
the brain is busy or speech went out <10s ago (VoiceBrain.busy + lastSpeechAt
stamp). Wired to app launch (4s after ready) + powerMonitor unlock-screen +
a debug IPC. AUTOSTART_GET/SET wrap setLoginItemSettings with the dev-mode
electron.exe path form; toggle state reads back OS truth.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 10 — Panel: three toggles in the Voice tab

**Files**

- Modify: `src/usage-panel/panel.tsx`

- [ ] READ the `VoiceTab` component (panel.tsx ~565-680). Add state after `ttsSpeed`:

```ts
const [wakeEnabled, setWakeEnabled] = useState(false);
const [greetEnabled, setGreetEnabled] = useState(true);
const [autoStart, setAutoStart] = useState(false);
```

Extend the settings load effect:

```ts
setWakeEnabled(s?.voiceWakeEnabled ?? false);
setGreetEnabled(s?.greetingEnabled ?? true);
```

and add an autostart read (OS truth) to the same effect:

```ts
window.foxy
  ?.autostartGet?.()
  .then((r: { enabled: boolean }) => setAutoStart(!!r?.enabled));
```

- [ ] Add a new card between the "Voice assistant" card and the "Speech (TTS)" card:

```tsx
<div className="card">
  <div className="card-title">Hands-free & presence</div>
  <label className="setting-row">
    <input
      type="checkbox"
      checked={wakeEnabled}
      onChange={(e) => {
        const v = e.target.checked;
        setWakeEnabled(v);
        window.foxy.setSetting("voiceWakeEnabled", v);
      }}
    />
    Wake word — “Hey Foxy” (always listening)
  </label>
  <div className="card-hint">
    Keeps the mic open and starts a turn when you say “Hey Foxy”. A mic badge
    shows on the mascot while armed. Recording auto-stops when you finish
    speaking — no second press.
  </div>
  <label className="setting-row">
    <input
      type="checkbox"
      checked={greetEnabled}
      onChange={(e) => {
        const v = e.target.checked;
        setGreetEnabled(v);
        window.foxy.setSetting("greetingEnabled", v);
      }}
    />
    Greet me on unlock (first of the day gets the brief)
  </label>
  <label className="setting-row">
    <input
      type="checkbox"
      checked={autoStart}
      onChange={(e) => {
        const v = e.target.checked;
        setAutoStart(v);
        window.foxy
          .autostartSet(v)
          .then((r: { enabled: boolean }) => setAutoStart(!!r?.enabled));
      }}
    />
    Start Foxy at login
  </label>
  <div className="card-hint">
    In dev this registers the Electron binary; the packaged app registers
    itself.
  </div>
</div>
```

- [ ] Run `npm run build:panel` → exit 0; `npx tsc --noEmit --jsx react-jsx --module esnext --moduleResolution bundler --target ES2022 --lib ES2022,DOM,DOM.Iterable --skipLibCheck --strict src/usage-panel/panel.tsx` → exit 0.
- [ ] Commit:

```
git add src/usage-panel/panel.tsx
git commit -m "feat(voice): Settings toggles — wake word, unlock greeting, start at login

Autostart toggle reads back OS login-item truth after each change.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Task 11 — Live verification + spec status

**Files**

- Modify: `docs/specs/2026-07-02-voice-handsfree-presence-design.md` (checkpoints), this plan (Status)

- [ ] Full suite: `npm run test:voice` → **expect `All 14 harnesses passed`**; `npm run build` → exit 0.
- [ ] Live wake round-trip (real whisper, synthetic speech is NOT reliable — use the kokoro voice to speak the wake phrase into a WAV, then feed its PCM):

```
node -e "(async () => {
  const { loadTs } = require('./tests/voice/esbuild-load.cjs');
  const { matchWake } = loadTs('src/main/agent/voice/wake-matcher.ts');
  // whisper-transcribe a locally synthesized 'Hey Foxy?' clip
  const path = require('path');
  process.env.HF_HUB_DISABLE_SYMLINKS_WARNING = '1';
  const { NativeWhisper } = loadTs('src/main/agent/voice/whisper/native-whisper.ts');
  const w = new NativeWhisper({ scriptPath: path.resolve('src/main/agent/voice/whisper/transcribe_server.py'), model: 'base.en' });
  // Synthesize with kokoro OUTSIDE electron is heavy here; instead transcribe the
  // repo dev fixture if present, else print SKIP for manual mic test.
  console.log('manual step: enable wake in the app and say hey foxy — check [VOICE] wake matched in logs');
  w.dispose();
})();"
```

→ the REAL check is in-app (next step); this step just documents it. (Deterministic wake-matcher behavior is already harnessed in Task 2.)

- [ ] In-app smoke (`npm run dev`, watch the log):
  - wake OFF (default): no `[VOICE:wake] listening` line, no mic badge.
  - Toggle "Wake word" in Settings → `[VOICE:wake] listening (wake word armed)` + badge appears; say "Hey Foxy" → `[VOICE] wake matched:` → "Yes?" plays → recording starts → speak a question → silence → `auto-endpoint → send` → streamed reply.
  - Testing tab / devtools: `window.foxy.testGreeting()` → first call speaks the brief; immediate second call (ignoreThrottle debug) speaks again; check `[VOICE]` logs.
  - Real unlock check: lock (Win+L) then unlock → greeting or Welcome back (within throttle rules).
  - Autostart toggle on → `app.getLoginItemSettings().openAtLogin` true (visible: toggle stays checked after panel reopen); toggle off → unchecked.
- [ ] Owner ear test: endpoint doesn't clip sentence ends; wake trigger feel; greeting tone.
- [ ] Update the spec's Assumptions & Unknowns with observed results (wake latency, endpoint feel, unlock-screen fired: yes/no) and set spec Status to `Implemented`; set this plan's Status to `Complete`.
- [ ] Commit:

```
git add docs/specs/2026-07-02-voice-handsfree-presence-design.md docs/specs/plans/2026-07-02-handsfree-presence.md
git commit -m "docs(voice): hands-free + presence checkpoints resolved

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>"
```

---

## Self-review notes (done while writing)

- **Spec coverage:** §5.1 endpoint → Tasks 1+6 · §5.2 wake (gate/listener/matcher/ack+700ms toggle/badge/toggle-default-off) → Tasks 2,3,7,8,10 · §5.3 autostart (dev/packaged forms, OS truth read-back) → Tasks 9(4)+10 · §5.4 greeting (composer, service guards, isBusy = brain.busy + lastSpeechAt<10s, outOfBand speech, persistence) → Tasks 4+9 · §5.5 settings/IPC → Task 5 · §6 verification → Tasks 1-4,6,9 harnesses + Task 11 live · §7 unknowns → Task 11 checkpoints.
- **Type consistency:** `EndpointDetector.feed(rms, frameMs)` used identically in Task 6; `WakeGate.feed` same shape; `GreetingDeps` matches the main.ts wiring; `recorder.start(onFrame?)` signature updated in BOTH the controller deps type and the fake in controller-endpoint.test.cjs; preload names (`voiceWakeAudio`, `onVoiceWakeState`, `autostartGet/Set`, `testGreeting`) match notch.tsx/panel.tsx usage.
- **Known accepted risks (spec §7):** RMS constants are laptop-mic guesses; two simultaneous getUserMedia streams assumed OK (fallback documented in spec); wake accuracy measured by living with it.
- **Versions:** no new packages anywhere; Electron 33.4.0 APIs verified against the installed electron.d.ts.
- **Placeholder scan:** the Task 11 "live wake round-trip" step deliberately resolves to the in-app manual check (deterministic matcher logic is harnessed in Task 2); no TBDs remain.
