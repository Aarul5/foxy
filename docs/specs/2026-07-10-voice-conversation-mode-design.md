# Voice Conversation Mode — barge-in, follow-up window, session memory

- **Date:** 2026-07-10
- **Status:** Implemented (commits 7f55d6a..e65ae83) — live checkpoints pending owner ear test
- **Branch:** `foxy-connector`
- **Owner ask:** interrupt Foxy mid-answer; answer its follow-up questions live
  ("shall I prep it?" → "yes"); remember session context so "it/that" resolves.

## 1. Decisions (owner-approved)

- Barge-in = **command phrases only** ("stop", "Hey Foxy …") while Foxy speaks —
  robust against Foxy hearing itself; any-speech interrupt declined.
- **~5s follow-up mic window** after conversational replies (reuses the shipped
  `thenRecord` + 5s dead-air cancel primitive — no new endpoint config).
- Session id **persists across restarts**, scoped to the local day.

## 2. Design

### 2.1 Barge-in (command semantics during playback)

- `WakeListener` no longer pauses during `speaking` — it tags each shipped
  window with the renderer voice state: `voiceWakeAudio(pcm, during)`. Still
  fully paused during `recording`/`thinking`.
- Main routes the transcript through a **pure** `routeWakeTranscript(text,
during)`:
  - `during: "idle"` → today's behavior (bare wake → ack+mic; ride-along → ask).
  - `during: "speaking"` → `matchStop` whole-utterance → **stop**; wake with
    remainder → **stop + ask remainder**; bare wake → **stop + open mic**;
    anything else → **ignore** (echo safety: Foxy's own speech through the
    speakers can't match a whole-utterance command).
- Stop goes through `voiceSession.handleUtterance` (existing path: aborts brain
  - pipeline + clears renderer queue).

### 2.2 Follow-up window ("live way to say yes")

`thenRecord: true` is set on three more speech sends:

1. **Conversational reply turns**: `voiceSession.converse` requests follow-up →
   `speakStream(oob, followUp=true)` → the SpeechTurn's zero-length **final
   marker** carries `thenRecord`. Mic opens the moment the reply finishes;
   5s of silence closes it quietly (shipped bail-out).
2. **Write-confirm proposals** (`[CONFIRM] …?` one-shots) — yes/no is live.
3. **Alert speech with options** (`render()` of ask/confirm alerts, e.g.
   meeting-prep) — spoken option answers are live.

NOT set on: Testing-tab typed queries, greetings, control acks ("Okay,
approved."). The existing mic badge + recording state show while open.

### 2.3 Session memory

- In-run continuity already works (`--resume`, live-proven). New:
  `VoiceSession` accepts `persistedSession: { get(): {id?, date?}, set(id,
date): void }` wired to settingsManager (`voiceSessionId`,
  `voiceSessionDate`).
- On construction: adopt the persisted id **only if** `date` is today
  (day-scoped — yesterday's thread doesn't bleed into today).
- **Stale-id resilience**: if a turn fails while using a _restored_ id, clear
  it and retry once fresh (a broken/garbage-collected CLI session must not
  brick the morning).

## 3. Touched files

`src/notch-renderer/voice/wake-listener.ts` (state tag) ·
`src/notch-renderer/notch.tsx` + `src/preload.ts` (pass-through) ·
`src/main/agent/voice/wake-route.ts` (NEW, pure router) ·
`src/main/agent/voice/speech-pipeline.ts` (final-marker flag) ·
`src/main/agent/voice/voice-session.ts` (follow-up intent, persisted session,
stale retry) · `src/main/main.ts` (wiring) · `tests/voice/*`

## 4. Verification

Harnesses: `wake-route` pure matrix (idle/speaking × stop/wake/ride/noise);
pipeline final-marker `thenRecord`; session persistence (adopt today / reject
yesterday / save on change / stale-id retry); controller follow-up open
(already covered by thenRecord tests). Live: interrupt a long answer with
"stop"; "Hey Foxy no, tomorrow's meetings" mid-reply; answer a prep alert and a
[CONFIRM] with bare "yes"; restart app and reference "it" same-day.

## 5. Assumptions & Unknowns

- **Echo**: whole-utterance command matching assumed sufficient during
  playback with echoCancellation on. Checkpoint: live "stop" while Foxy speaks
  at normal volume; if self-trigger appears, require the wake prefix for stop
  too.
- **2s wake window** limits mid-speech corrections to short phrases
  ("Hey Foxy, stop", "Hey Foxy, tomorrow") — documented behavior, not a bug.
- **Persisted resume validity** across CLI restarts/updates assumed; the
  stale-id retry is the safety net.
- Follow-up mic during a reply that itself asked nothing: opens anyway for 5s
  (accepted — silent close is unobtrusive).
