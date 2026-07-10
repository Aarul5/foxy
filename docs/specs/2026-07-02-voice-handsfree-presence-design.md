# Hands-free Voice + Always-there Presence Design (Phases 2+3)

- **Date:** 2026-07-02
- **Status:** Implemented (see docs/specs/plans/2026-07-02-handsfree-presence.md). Headless smoke observed: pre-warm chain + ack cache + wake-ack synth OK; first-of-day greeting spoke ~5s after voice init (394KB brief WAV); wake listener stays OFF by default (no listening line). Pending owner checks: live "Hey Foxy" trigger feel, Win+L unlock greeting, endpoint clipping by ear.
- **Branch:** `foxy-connector`
- **Owner ask:** "a buddy always there to talk and support when I open the laptop" — hands-free conversation + presence at login/unlock.

## 1. Problem

After the streaming work (Phase 1), Foxy converses fast — but only when summoned:
tap to start, tap again to stop, no wake word, nothing at login or unlock.
Foxy is a tool you operate, not a buddy who's there.

## 2. Goal / non-goals

**Goal:**

- Speak a turn hands-free: recording **auto-stops on silence** (no second tap).
- Say **"Hey Foxy"** to start a turn without touching anything (opt-in).
- Foxy **starts with Windows** (opt-in) and **greets on unlock/login** — the
  day's first interaction gets an instant local brief ("Morning Arul — 3
  meetings today, first at 10."), later unlocks a short "Welcome back."

**Non-goals (later phases):** persistent memory/persona (Phase 4), one-turn
writes and task extraction (Phase 5), ML VAD models, multilingual wake words,
fixed-time digest jobs (first-unlock chosen instead), remote wake devices.

## 3. Decisions taken (owner, 2026-07-02)

1. Wake engine: **whisper-based** (reuse the warm worker; zero new deps,
   on-device) — not Porcupine (no external account wanted).
2. Always-listening: **off by default** (`voiceWakeEnabled`), Settings toggle,
   visible mic badge while live (owner is sometimes in public).
3. Greeting: **instant local brief** from sqlite calendar — no LLM call.
4. Digest trigger: **first unlock of the day**; later unlocks = "Welcome back."

## 4. Verified enablers (validated against source 2026-07-02)

- Electron **33.4.0** types: `powerMonitor.on("unlock-screen" | "lock-screen")`
  (electron.d.ts:9779/9943) and `app.setLoginItemSettings(Settings)` with
  `openAtLogin`, `path`, `args` (electron.d.ts:1636, 21219).
- `agentConnectorService.getMeetingsToday()` (connector-service.ts:336) —
  synchronous sqlite query `{id, title, startAt}` for local-midnight → +24h.
- Warm whisper transcribe measured at **~943ms** for a 0.5s window (live probe,
  Task 7); worker is persistent and pre-warmed when voice is enabled.
- Renderer capture stack (Recorder: getUserMedia + AudioContext(16000) +
  ScriptProcessorNode) and the speech-turn pipeline (speakText/speakStream with
  turn ids + `outOfBand`) are live from Phase 1.
- Scheduler supports `kind: "daily"` (scheduler.ts:48) — noted, NOT used
  (first-unlock design needs no job).

## 5. Design

### 5.1 Auto-endpoint (always on once shipped)

New pure module `src/notch-renderer/voice/endpoint.ts`:

```
EndpointDetector(cfg { speechRms=0.015, minSpeechMs=600, silenceMs=900,
                       maxTurnMs=15000, frameMs (derived from buffer size) })
  .feed(rmsOfFrame) → "continue" | "send" | "too-long"
```

State: accumulate `speechMs` while rms ≥ speechRms; once `speechMs ≥
minSpeechMs`, a run of `silenceMs` below threshold → `"send"`; total elapsed ≥
maxTurnMs → `"too-long"` (treated as send). The Recorder computes per-frame RMS
(it already walks the samples) and the VoiceController consumes verdicts:
`"send"` triggers the same path as the second tap. Tap-to-stop still works and
wins. No settings UI — constants centralized in the module (tunable later).

### 5.2 Wake word "Hey Foxy" (opt-in)

- **Renderer** `src/notch-renderer/voice/wake-listener.ts`: persistent quiet
  capture (own getUserMedia + 16k context, muted sink). Maintains a rolling
  ~2.0s ring buffer. RMS gate: when a speech burst ≥350ms is followed by
  ~250ms dip (word boundary-ish) OR the burst reaches 1.2s, snapshot the last
  ≤2.0s and send once over `VOICE_WAKE_AUDIO` (renderer→main, transferable).
  Cooldown 2s after each snapshot. Paused (capture kept, sends dropped)
  whenever the voice state is not `idle`, and fully stopped when
  `voiceWakeEnabled` is off.
- **Main** `src/main/agent/voice/wake-matcher.ts` (pure) +
  handler in main.ts: transcribe the window on the warm worker, then
  `matchWake(text)`: normalized fuzzy match — accepts "hey foxy", "hey foxy,",
  "a foxy", "hey fox e", "hey foxey", "heyfoxy" as a PREFIX or whole utterance;
  rejects when followed by >4 extra words (that's a sentence, not a summon) and
  rejects non-wake text. On match: play the cached "Yes?" ack chunk first
  (synthesized into the existing ack cache at warm-up), THEN send
  `VOICE_TOGGLE` after a fixed ~700ms delay so recording starts as the ack
  ends — Chromium's echoCancellation (already on in the capture constraints)
  guards against the tail of Foxy's own ack being transcribed.
- **Wake + turn interplay:** while a turn records/thinks/speaks, wake sends are
  dropped (renderer checks its own voice state). After the turn returns to
  idle, wake resumes.
- **Indicator:** notch shows a small mic badge whenever the wake listener is
  actively capturing (`voiceWakeEnabled && voiceEnabled`). Settings Voice tab
  gains the "Wake word — Hey Foxy (always listening)" toggle, default OFF.

### 5.3 Auto-start at login (opt-in)

Settings Voice tab toggle "Start Foxy at login" (`autoStartEnabled`, default
off) → main handler calls:

```ts
app.setLoginItemSettings(
  app.isPackaged
    ? { openAtLogin: enabled }
    : {
        openAtLogin: enabled,
        path: process.execPath,
        args: [path.resolve(app.getAppPath())],
      }, // dev: electron.exe <app>
);
```

The toggle renders from `app.getLoginItemSettings().openAtLogin` (OS truth),
not the stored setting. Dev-mode caveat documented in Settings hint text.

### 5.4 Greeting service (first-of-day brief)

New `src/main/agent/greeting/greeting-service.ts`:

- **Pure composer** `composeGreeting(now, meetings, isFirstOfDay)`:
  - First of day: `"<Morning|Afternoon|Evening> Arul — you have N meetings
today[, first at H:MM| — next at H:MM]. Say hey Foxy, what's new, for the
full rundown."` Handles 0 meetings ("no meetings today — clear runway."),
    1..N, all-past-meetings (next → none), and omits the rundown offer after
    the first greeting of the day.
  - Not first: `"Welcome back."` (no data).
- **Impure service**: subscribes `app whenReady` (launch counts as an unlock)
  and `powerMonitor.on("unlock-screen")`. Guards: `voiceEnabled &&
greetingEnabled`; busy-skip via an injected `isBusy()` — main implements it as
  "a brain turn is in flight OR any speech chunk was sent in the last 10s"
  (main stamps `lastSpeechAt` at every `VOICE_PLAY_AUDIO`/`VOICE_SPEAK` send);
  throttle: ≥5 min since the last greeting; "first of day" = persisted
  `lastGreetingDate` (YYYY-MM-DD local) ≠ today. Speaks via
  `speakText(text, /*outOfBand*/ true)` — the controller's idle guard requires
  it (lesson from b02a588).
- Persistence: `lastGreetingDate` + `lastGreetingAt` in settings store.
- Setting `greetingEnabled` default **on** (inert until voiceEnabled).

### 5.5 Settings & IPC surface

- `AppSettings` adds: `voiceWakeEnabled?: boolean` (false),
  `greetingEnabled?: boolean` (true), `autoStartEnabled?: boolean` (false).
- IPC adds: `VOICE_WAKE_AUDIO` (renderer→main, PCM window),
  `VOICE_WAKE_STATE` (main→renderer: wake active on/off for the badge — driven
  by settings changes), `AUTOSTART_GET` / `AUTOSTART_SET` (panel↔main).
- Panel Voice tab: three toggles + hint text; notch: mic badge.

## 6. Verification plan

1. **Pure harnesses** (`tests/voice/`, repo pattern): `endpoint.test.cjs`
   (speech→silence send, min-speech gate, max-cap, tap-still-wins semantics),
   `wake-matcher.test.cjs` (accepts incl. mishears, rejects sentences/noise),
   `greeting.test.cjs` (composer: 0/1/N meetings, next-meeting selection,
   day rollover, welcome-back, offer-once).
2. **Live wake round-trip**: script feeds a recorded "hey foxy" WAV through
   the real whisper worker + matcher (record via the ear test if no fixture).
3. **In-app smoke**: launch with wake off → no mic badge, no wake sends; turn
   wake on → badge appears; unlock simulation (debug IPC or lock/unlock the
   real session) → greeting speaks once, second unlock → "Welcome back."
4. **Owner ear test**: wake trigger feel, endpoint cut-off timing (does it
   clip your sentence ends?), greeting tone.

## 7. Assumptions & Unknowns

- **Wake false-accept/miss rates** unknown until lived with; mitigations:
  strict prefix match + 2s cooldown + opt-in default-off. Checkpoint: a week
  of real use; add a sensitivity setting only if needed (YAGNI now).
- **RMS thresholds** (0.015 speech, 900ms silence) are laptop-mic guesses;
  constants centralized for quick tuning. Checkpoint: ear test.
- **`unlock-screen` fires on this Win 11 build** — types confirm the API;
  behavior validated live in the in-app smoke.
- **Two simultaneous getUserMedia captures** (wake listener + turn recorder)
  are assumed fine in Chromium (same device, two streams). If not, the wake
  listener hands its stream to the recorder instead. Checkpoint: first live
  wake→turn.
- **Whisper on ≤2s windows** returns quickly enough (~1s measured on 0.5s
  silence; speech windows may run slightly longer). Checkpoint: live wake
  round-trip timing.
- **Dev auto-start** registers `electron.exe` (dev path) — acceptable for now;
  the packaged build is the durable target.
- Greeting name "Arul" hardcoded in the composer for now (Phase 4 persona/memory
  will own it).

## 8. Out of scope (recorded)

Phase 4: memory/persona (greeting name, preferences). Phase 5: one-turn
writes, task extraction. Sensitivity sliders, custom wake phrases, ML VAD.
