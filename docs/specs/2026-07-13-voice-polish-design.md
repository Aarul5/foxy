# Voice Polish — second wake word, stop reliability, no-loop, editable rules

- **Date:** 2026-07-13
- **Status:** Approved design
- **Branch:** `foxy-connector`

## Owner asks (verbatim intent)

1. "foxy" alone works as a wake word alongside "hey foxy".
2. "Hey foxy stop" while Foxy speaks must actually stop it (live failure:
   whisper misheard it as "I'm gonna help stop" → ignored).
3. Saying "No" to a Foxy question must not loop ("got it, will check…" → re-ask).
4. Spoken narration during tool use = ONE short line, not detailed reasoning.
5. A user-editable rules file the headless brain always loads (data-source
   routing: calendar→Outlook-synced foxy tools; Notion/Slack/ADO→their MCPs).

## Design

1. **Wake forms**: add bare `foxy`/`foxi`/`foxie`/`foxey` to `WAKE_FORMS`
   (prefix rules unchanged). Contract change: bare "foxy" now wakes — accepted
   false-trigger risk per owner.
2. **Stop leniency during playback only** (`routeWakeTranscript`, speaking
   branch): stop when `matchStop(text)` OR the wake remainder is a stop phrase
   OR the utterance is ≤8 words and contains the word "stop"/"cancel" —
   catches whisper mishears. Echo-safe: logs show Foxy's own audio never
   reaches transcripts (echoCancellation); idle branch unchanged.
3. **Prompt rules** (VOICE_SYSTEM additions): decline → acknowledge ≤3 words,
   drop topic, never re-ask; pre-tool narration ≤1 short line, no detailed
   reasoning aloud.
4. **Editable rules file**: `<userData>/voice/FOXY-RULES.md` — seeded on
   startup if missing (NEVER overwritten), read fresh on EVERY brain turn and
   appended to the system prompt (probe showed native CLAUDE.md loading is
   unreliable under the owner's user-level hooks — explicit injection is
   deterministic and applies edits on the next turn, no restart).
   `VoiceBrainOpts.system` becomes a per-turn resolver `() => string`.
   Settings → Voice gains an "Edit rules" button (`shell.openPath`).

## Verification

Harness updates: wake-matcher (bare foxy accept set), wake-route (mishear stop
matrix), new rules-file harness (seed-if-missing / never-overwrite / read).
Live: "foxy, what's on today"; "hey foxy stop" mid-reply; decline a proposal
with "no" (no loop); edit FOXY-RULES.md → next turn honors it.

## Assumptions & Unknowns

- ≤8-word stop-word rule could false-trigger if someone near the mic says a
  short "…stop…" sentence during playback — accepted; playback-only scope.
- Whisper's mishearing of the wake phrase during playback reduces barge-in
  reliability inherently; bare "foxy" + lenient stop mitigate, not eliminate.
- Rules file grows the per-turn system prompt; owner keeps it short.
