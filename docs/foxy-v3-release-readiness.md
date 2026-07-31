# Foxy V3 release readiness

Status: **V3 local conversation is now the development default; GA remains
blocked pending physical runtime qualification.**

This document distinguishes repository verification from what has actually
been proven with a microphone, speaker, packaged build, and release canary.

## Default-runtime decision

The V3 interaction model is the default for both new and existing
installations after the application restarts:

- `src/shared/voice-orchestration.ts` defaults continuous media, semantic turn
  adjudication, actor-owned provider effects, event orchestration,
  AudioWorklet capture, neural VAD, streaming STT, and natural barge-in to
  enabled.
- `src/main/settings-manager.ts` performs a one-time
  `voiceOrchestrationVersion: 1` migration. It promotes those local V3 flags
  even when an existing `foxy-settings.json` contains the old default-off
  values.
- Cloud STT/TTS, structured tools, read actions, write actions, and automatic
  provider selection remain separately consented and default-off.
- Exact heard-state remains default-off until production speech payloads carry
  actor-planned V3 utterance/audio identities. Its ledger, reconciliation, and
  sample-boundary tests exist, but enabling the flag before that final adapter
  is connected would overstate what the user actually heard.

The old wake route remains in the tree only as an explicit rollback/emergency
compatibility path. It is not the normal V3 turn authority.

## Current V3 live path

1. Enabling Voice is the explicit gesture that opens an engaged continuous
   microphone session. `Ctrl+Alt+F` can re-engage it after a pause or recovery.
2. `src/notch-renderer/voice/continuous-turn-capture.ts` receives the shared
   AudioWorklet frames, preserves bounded pre-roll, starts on VAD speech, and
   closes the utterance after 650 ms of endpoint silence (30-second hard
   bound). It does not match a wake phrase.
3. `src/notch-renderer/notch.tsx` sends the bounded utterance through the
   existing local STT transport while forwarding content-free acoustic
   evidence to the V3 runtime.
4. `src/main/main.ts` submits the final transcript directly to
   `VoiceV3ContinuousRuntime.observeTranscriptWindow`. `routeWakeTranscript`
   is reached only when the V3 live path is ineligible.
5. `src/main/agent/session-v3/continuous-runtime.ts` commits the semantic turn
   through the event-sourced session actor. The actor owns generation start,
   provider-effect execution, cancellation, and stale-output quarantine.
6. The current model/TTS implementation is reused through
   `VoiceSession.handleUtterance(..., { outOfBand: true, followUp: false })` as
   an adapter inside the actor-owned effect. `VoiceSession` no longer decides
   when a V3 turn begins, and it cannot reopen a legacy follow-up window.
7. While Foxy speaks, the duplex governor uses render/microphone evidence to
   duck on qualified near-end speech. The captured overlap is then classified
   semantically: acknowledgements/backchannels do not replace the turn;
   sustained corrections or stop intent flush playback and cancel the active
   generation.
8. Actual playback completion, rather than model completion, closes the V3
   generation and turn.

## Why the 2026-07-31 run felt like the old product

The inspected log
`%APPDATA%\foxy\logs\audit-2026-07-31.log` showed that the new components were
present but not authoritative:

- `v3ProviderEffects=false` and `v3HeardState=false`;
- the compatibility `ManagedVoiceSession`, `VoiceController`, and wake route
  still owned live input/output;
- 207 semantic endpoint candidates were observed, but 162 were revoked and 45
  were discarded without a transcript; none became an accepted semantic
  interruption;
- apparent “interrupted” records occurred after playback completion, so they
  were not successful barge-ins; and
- measured first-audible waits included approximately 74.7 s, 38.2 s, and
  31.1 s.

The root cause was therefore architectural composition, not merely model or
hardware latency: the V3 actor was effectively shadow/scaffolding while the
legacy trigger-window pipeline remained the live authority. Calling that state
a completed V3 experience was incorrect.

A runtime recheck immediately before this cutover found the persisted
installation still had no `voiceOrchestrationVersion`,
`v3SemanticTurn=false`, and `v3ProviderEffects=false`. The latest log also
ended with an uncaught `VoiceGenerationSupersededError` when a canceled
generation emitted a late stream delta. The migration corrects the former;
`GenerationQuarantine.accept` now drops and audits a stale event-emitter delta
without throwing outside the provider promise.

## Repository verification — current branch

The V3-default cutover currently passes:

- main-process TypeScript compilation;
- preload TypeScript compilation;
- production notch-renderer Vite build;
- continuous-turn capture tests (pre-roll, sub-two-second endpoint,
  assistant-playback exclusion, and clean next-turn reset);
- generation-quarantine tests proving a late stream callback is dropped
  without an uncaught exception;
- V3 live-default tests (wake-free turn, actor-owned effect, backchannel,
  interruption cancellation, and playback-completion boundary); and
- the complete voice regression suite: **109/109 harnesses passed**.

These are code and deterministic simulation results. They do not replace a
fresh manual run of the rebuilt application.

## Required manual acceptance run

Restart the application so the settings migration is applied, enable Voice,
and verify the following in one engaged session:

1. Say an ordinary question without “Foxy” and without pressing the hotkey.
   It must be transcribed and answered.
2. Ask a follow-up after the answer. It must work with no wake phrase and no
   five-second trigger window.
3. During a long answer, say a short “yeah” or “mm-hm.” Playback may duck
   briefly but must continue without starting a replacement answer.
4. During another long answer, say “stop” or a sustained correction such as
   “No, I meant tomorrow.” Playback must stop promptly and only the replacement
   turn may continue.
5. Disable Voice. The V3 device state must close/mute and ordinary speech must
   produce no transcript or action.
6. Inspect the new audit log for `v3.live_turn_decision`, generation
   cancellation, and playback lifecycle records. Compare endpoint-to-STT,
   model-first-token, TTS-first-chunk, and first-audible latency.

The application must be restarted after pulling this cutover; a Vite renderer
hot reload alone does not recreate the Electron main process or run the
settings migration.

## Remaining release blockers

| Required evidence | Current state |
| --- | --- |
| Fresh local microphone/speaker acceptance run on this cutover | Required |
| Exact actor-planned utterance identity on production audio and heard-state enabled | Not yet composed |
| Headset, speakers, echo, noise, hum, music, and multi-speaker corpus | Missing |
| Packaged clean-machine run | Missing |
| Eight-hour continuous soak and memory/queue bounds | Missing |
| Forced process/device/provider recovery | Deterministic tests only |
| Privacy/mute adversarial qualification | Deterministic tests only |
| Accessibility and supported-language cohorts | Missing |
| Continuous-conversation canary and two stable release cycles | Missing |
| Explicit compatibility-retirement approval | Missing |

The V3 release evidence guard remains intentionally fail-closed while these
items are absent. “V3 is the development default” does not mean “V3 is
qualified for general availability.”

## Compatibility and rollback

Compatibility modules are retained so an operator can roll back a broken
session without deleting V3 event/action history. A rollback may explicitly
disable the V3 continuous/semantic/provider flags, after which the old
push-to-talk/wake path becomes eligible again. It must never become
authoritative merely because it is still compiled.

Any privacy anomaly, repeated self-interruption, provider output after
cancellation, playback-accounting regression, or unreconciled action disables
the affected V3 capability and its dependents. The microphone closes/mutes,
stale effects remain quarantined, and actions stay disabled unless separately
authorized.

## Next implementation boundary

The next code phase is exact production heard-state composition:

1. assign stable text ranges before TTS;
2. have the actor plan each utterance and scheduled audio range;
3. attach `VoiceV3ScheduledAudioIdentity` to every playback chunk;
4. consume renderer sample acknowledgements;
5. repair context to the acknowledged heard prefix on interruption; and
6. only then promote `v3HeardState` to the default.

After that code phase, physical live-audio and latency evidence—not more
architecture scaffolding—is the release-critical work.
