# Foxy V3 release readiness

Status: release-blocked by design. This document is a truthful handoff, not a
GA declaration.

## What is locally implemented

The `codex/foxy-v3-orchestration` branch contains reviewable, default-off
increments for:

- the event-sourced session decision core, SQLite event store, snapshots,
  mailbox actor, effect journal, generation cancellation, and late-output
  quarantine;
- shadow projection and continuous engaged-session media ownership with a
  fresh explicit start gesture, then no wake-word/trigger-window requirement;
- VAD plus semantic endpoint/intent adjudication, ambient/backchannel/noise
  rejection, two-stage interruption, deterministic stop, and natural timing
  policy;
- provider route/effect contracts with generation-safe streaming output;
- exact playback sample acknowledgements, actual-heard projection, interruption
  barrier, and context repair;
- durable action candidate/policy/approval/journal/outbox/lock/recovery
  mechanics;
- exact default-off `developer.git_status@1` and
  `developer.write_text_file@1` descriptors;
- an isolated one-request executor process and divergence-safe compensation for
  the exact file write;
- fail-closed startup recovery, content-free canonical diagnostics,
  dependency-aware rollout rollback, and operator kill behavior; and
- a dedicated V3 startup composition plus machine-readable release and
  compatibility-retirement gates.

The automated regression suite exercises these contracts with fake providers,
deterministic audio/state simulations, real SQLite crash states, real fixed Git
process requests, and a real forked file executor in a temporary workspace.

## Observed development smoke run — 2026-07-31

A local development run from commit `1ea6724` was inspected against
`%APPDATA%\foxy\logs\audit-2026-07-31.log`. It provides the following bounded
evidence:

- the Electron/Vite development application launched from this checkout with
  Voice enabled and completed its startup sequence;
- the V3 release guard remained fail-closed
  (`stage=blocked`, 14 evidence classes missing, zero stable release cycles,
  and legacy retirement denied);
- startup recovery completed with zero sessions or actions requiring repair,
  zero manual-review items, and zero integrity issues;
- `v3ShadowSession` was enabled while the continuous-media, semantic-turn,
  provider-effect, heard-state, and read/write-action V3 flags remained off;
- one compatibility voice turn traversed listening, thinking, speaking, and
  idle, producing four shadow comparisons; all four were aligned, informational
  results with no critical or misaligned comparison;
- local speech output completed successfully on the compatibility provider
  path; and
- the V3 device acknowledgement was closed, stopped, and muted, exactly
  matching the disabled continuous-media policy. The inspected run contained
  no V3 open-device command, no V3 semantic event, and no audit error.

This is a **development startup and shadow-parity smoke pass**, not
clean-machine packaging, continuous-listening, device-matrix, acoustic,
accessibility, soak, chaos, privacy-adversarial, canary, or GA evidence. Local
compatibility STT/TTS success also does not qualify the actor-owned V3 provider
effect path. No release-evidence record should be admitted from this run.

The next local promotion check is an explicitly supervised run with
`v3ContinuousMedia` and `v3SemanticTurn` enabled, while keeping
`v3ProviderEffects`, `v3HeardState`, `v3ReadActions`, and `v3WriteActions`
disabled. That run must demonstrate an engaged open/live device state,
content-free semantic events, explicit mute/close behavior, and fail-closed
device-loss handling before it can be recorded as a continuous-media smoke
result.

## Why GA and legacy retirement are blocked

Passing repository tests cannot supply the following evidence:

| Required evidence | Current state | Required producer |
| --- | --- | --- |
| Clean-machine packaged application | Missing | signed packaging/release run |
| Physical microphone/speaker/device matrix | Missing | supported Windows hardware lab |
| Echo, noise, music, multi-speaker, pause, hum, backchannel, and interruption corpus | Missing | consented/licensed evaluation program |
| Accessibility and supported-language cohorts | Missing | accessibility/language evaluation |
| Continuous eight-hour soak and memory/queue bounds | Missing | packaged runtime soak |
| Forced-process/device/provider chaos recovery | Missing | packaged fault-injection run |
| Privacy/mute and adversarial ambient-action program | Missing outside deterministic tests | privacy/security qualification |
| Continuous-listening canary | Missing | release telemetry/canary |
| Read/write action canary | Missing | separately authorized action canary |
| Two distinct stable release cycles | Missing | release operations |
| Explicit product retirement approval | Missing | product owner |

The gate in
`src/main/agent/voice/release-readiness/v3-release-readiness.ts` requires content-free,
hash-addressed evidence for every applicable item. Two records for one release
do not count as two stable cycles; the latest failure or expired record revokes
eligibility.

## Deliberately retained compatibility

`src/main/agent/voice/release-readiness/legacy-compatibility-manifest.ts`
inventories the
manual `VoiceSession`, `ManagedVoiceSession`, `ConversationManager`,
`VoiceTurnTracker`, renderer controller, wake route, and textual `[CONFIRM]`
presentation adapter. The retirement guard rejects removal until full action
GA, two stable cycles, and explicit product approval all pass.

The manual push-to-talk route is an emergency fallback and may remain after
other compatibility components retire.

## Production integration boundary

The branch is a viable V3 foundation, but it is not yet the fully enabled
hands-free product:

- V3 feature flags remain default-off.
- `VoiceV3ContinuousRuntime` currently runs semantic/session authority with
  provider effects disabled in production composition. The provider effect
  adapters are proven behind typed ports, but live ASR/model/TTS delivery must
  be composed and qualified with real credentials/devices before the
  `v3ProviderEffects` flag can be promoted.
- V3 read/write descriptors are not registered into a production model-facing
  action manifest. This prevents accidental autonomy before action routing,
  approval presentation, backup retention, and canary evidence are complete.
- Continuous production capture sends bounded acoustic evidence to the actor;
  the complete live transcript/provider path still requires its gated
  production adapter.

These are explicit rollout boundaries, not hidden fallbacks. The release gate
must remain blocked while they are unresolved.

## Evidence admission contract

Release evidence contains only:

- a schema version, evidence ID/kind, and release ID;
- pass/fail outcome;
- SHA-256 artifact and scope hashes;
- start/completion/optional expiry times; and
- bounded numeric measurements.

Arbitrary notes, transcripts, audio, paths, credentials, and free-form payloads
are rejected. Evidence admission must come from the release pipeline or an
equivalently trusted signed process; ordinary model output and application
settings are not release authority.

## Qualification order

1. Compose one real local ASR/model/TTS route behind `v3ProviderEffects`;
   demonstrate actor-owned start/cancel/output events and exact heard repair.
2. Compose the fixed Git read with committed-turn action candidates; keep
   writes off.
3. Run clean-machine, device, acoustic, accessibility, privacy, soak, and chaos
   programs; admit their artifact hashes.
4. Run continuous conversation canary and two stable release cycles.
5. Enable the exact file write only for a separate authorized action canary;
   establish private-backup retention and reconciliation operations.
6. Obtain explicit product retirement approval, then retire non-emergency
   compatibility components in isolated commits. Do not combine retirement
   with schema, provider, or action changes.

## Rollback

Any evidence failure, post-cancel output, playback regression, privacy anomaly,
unreconciled action, approval anomaly, or dependency violation disables the
affected V3 flag and its dependents. Sessions close muted; stale effects never
restart blindly; action evidence remains readable; a fresh explicit gesture is
required to start another continuous session. The manual fallback remains
available.
