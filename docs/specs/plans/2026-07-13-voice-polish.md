# Voice Polish Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use `drdr-engineering:subagent-driven-development` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** "foxy" wakes; stop works mid-speech despite whisper mishears; "No" never loops; narration is one line; a user-editable FOXY-RULES.md is injected into every brain turn (spec: `docs/specs/2026-07-13-voice-polish-design.md`).
**Architecture:** WAKE_FORMS additions (pure); playback-only lenient stop in `routeWakeTranscript` (pure); new `rules-file.ts` (seed-if-missing + read) resolved per turn via `VoiceBrainOpts.system: () => string`; VOICE_SYSTEM prompt additions; Settings "Edit rules" button via `shell.openPath`.
**Tech Stack:** Existing modules; no new packages. `npm run test:voice` (15 harnesses green at start).
**Status:** In progress — executed inline (owner-approved mode)

## Tasks

1. **wake-matcher: bare foxy forms** — RED: extend `tests/voice/wake-matcher.test.cjs` ACCEPT with "foxy", "Foxy?", "foxy what's up", "foxy stop"; MOVE bare "foxy" out of REJECT. GREEN: add `"foxy", "foxi", "foxie", "foxey"` to WAKE_FORMS. Commit `feat(voice): bare 'foxy' wake forms`.
2. **wake-route: lenient stop during playback** — RED: `tests/voice/wake-route.test.cjs` additions: ("I'm gonna help stop","speaking")→stop; ("foxy stop","speaking")→stop; ("hey foxy stop","speaking")→stop; ("please cancel that now","speaking")→stop; (9+-word sentence containing stop,"speaking")→ignore; ("I'm gonna help stop","idle")→ignore. GREEN: speaking branch adds `containsStopWord(text)` (normalize, ≤8 words, includes "stop"|"cancel") and stop when remainder is itself a stop phrase. Commit `fix(voice): lenient stop matching during playback`.
3. **rules-file module + injection** — RED: new `tests/voice/rules-file.test.cjs` (temp dir): `ensureRulesFile(p, seed)` creates with seed; second call with different seed does NOT overwrite; `readRules(p)` returns content, "" when missing. GREEN: `src/main/agent/voice/rules-file.ts`. Then wiring: `VoiceBrainOpts.system: string | (() => string)`; `ask`/`askStream` resolve at spawn. main.ts: seed `<voiceDir>/FOXY-RULES.md` at voice init with the data-source/style seed; brain constructed with `system: () => VOICE_SYSTEM + "\n\n" + readRules(rulesPath)`. Commit `feat(voice): editable FOXY-RULES.md injected into every brain turn`.
4. **Prompt rules + Edit button** — VOICE_SYSTEM additions (decline-once, one-line narration); IPC `VOICE_RULES_OPEN` (main: `shell.openPath(rulesPath)`), preload `voiceRulesOpen()`, panel Voice tab button "Edit voice rules". Build + suite + tsc panel/notch. Commit `feat(voice): decline/narration prompt rules + Edit-rules button`.
5. **Gate**: `npm run test:voice` all pass; `npm run build` clean; live checks (owner): "foxy what's on", "hey foxy stop" mid-reply, "no" decline, rules edit honored next turn. Docs statuses updated.

Self-review: spec items 1→T1, 2→T2, 3→T4(prompt), 4→T4(prompt), 5→T3+T4(button); no new packages; type change `system` resolver touches brain.ts only (buildVoiceArgs still takes a string).
