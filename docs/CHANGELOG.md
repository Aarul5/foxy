# Foxy — Development Changelog

## 2026-07-20 — NVIDIA cloud conversation provider foundation

### Done

- Added an opt-in NVIDIA Build/NIM conversation provider using the official
  OpenAI-compatible `/v1/chat/completions` API, including SSE streaming,
  cancellation, categorized errors, token/timing telemetry, and credential
  validation through `/v1/models`.
- Added a provider-neutral chat contract and declarative catalog for GLM 5.2,
  Kimi K2.6, Nemotron 3 Ultra, MiniMax M3, and DiffusionGemma. Per-model
  defaults and thinking/reasoning extensions are normalized in the adapter.
- Added deterministic capability/latency routing with per-task overrides and a
  default exclusion for MiniMax M3's non-commercial/evaluation use policy.
- Extended OS-encrypted credential profiles with an `llm` kind and added a
  dedicated validated settings/IPC/UI flow. Claude remains the safe default;
  cloud prompt/context transmission requires explicit consent and a validated
  NVIDIA profile.
- Added a hybrid voice brain. Existing tool/connector and authorized-write
  turns stay on Claude. NVIDIA failures can fall back to Claude only when
  enabled and before any streamed cloud output; cancellation never falls back.
  Provider reasoning is never sent to display or speech.
- Added content-free route/provider audit metadata and a production design with
  rollout and manual acceptance guidance.

### Verification

- Added four harnesses for settings privacy/fail-closed migration, catalog and
  license routing, model-specific payload/SSE/cancellation behavior, and hybrid
  routing/fallback/no-duplicate behavior.
- Full voice regression suite: all 86 harnesses pass. Main and preload TypeScript
  builds and usage-panel production build pass.

### Not done, and why

- No pasted key was copied into code, tests, logs, or settings. Live API tests
  require a newly rotated key entered by the owner through Foxy's encrypted UI.
- NVIDIA tool execution remains off because it must first match Foxy's exact
  schema, risk, approval-token, and idempotency guarantees.
- Vision/video input is represented by the common contract but not exposed in
  voice UI until attachment-specific consent and bounded preprocessing exist.
- Automatic routing remains opt-in pending live latency, quality, quota, and
  license acceptance across the selected NVIDIA models.

## 2026-07-20 — Conflict-free Foxy voice shortcut

### Done

- Changed the Foxy push-to-talk shortcut from `Ctrl+Shift+V`, which conflicts
  with Markdown Preview, to `Ctrl+Alt+F`.
- Added a persisted-settings migration so existing installations move off the
  old default on their next launch; non-default owner customizations remain
  unchanged.
- Made the Voice settings hint render the active shortcut from settings instead
  of hard-coding a label.

### Verification

- Added positive migration, customization-preservation, and display tests.
- Full voice regression suite: all 82 harnesses pass; affected main and usage
  panel production builds pass.

### Not done

- A full shortcut editor is not added in this change. Foxy continues to honor
  an existing non-default `voiceHotkey` value.

## 2026-07-16 — Cloud voice recovery and fallback visibility

### Done

- Fixed a circuit-recovery gap that could leave Gemini TTS excluded after rate
  limiting while hands-free mode continuously alternated between listening,
  thinking, and speaking without reaching `idle`.
- Recovery probes may now run during safe listening/interrupted gaps and are
  triggered immediately after playback completes or flushes. They remain
  blocked during thinking, tool execution, and speech playback.
- TTS selector logs, the content-free behavior audit, and diagnostics now
  identify the actually selected provider and explain when the configured
  Gemini profile fell back to local synthesis.
- Added a throttled user notification when cloud TTS fails before audio and
  Kokoro is used, including a specific Gemini usage-limit explanation.

### Verification

- Added wiring coverage for hands-free circuit recovery, explicit fallback
  reasons, and visible cloud-to-local fallback notifications.
- Full voice regression suite: all 81 harnesses pass.

### Not done

- The application does not bypass Gemini API quotas or retry rate-limited
  synthesis immediately. It preserves the cooldown and safe local fallback.
- Expressive performance still requires a successful Gemini synthesis; Kokoro
  intentionally receives a tag-free transcript.

## 2026-07-16 — Gemini expressive voice performance

### Done

- Implemented a provider-aware Claude voice-performance rule based on Google's
  Gemini TTS prompting guide. Expressive tags are enabled only for an eligible,
  validated Gemini TTS profile and are limited to two curated cues per reply.
- Added default-no-tag guidance, subtle delivery, transcript/performance
  coherence, confirmation protection, and exclusions for permissions, errors,
  warnings, emergencies, and other sensitive facts.
- Added deterministic tag sanitization. Gemini preserves allowed cues; local
  Kokoro, OpenAI, visible text, legacy speech, and local fallback strip them so
  bracketed directions cannot be spoken literally.
- Reworked Gemini prompts into an Audio Profile, Scene, Director's Notes,
  Sample Context, and explicitly delimited Transcript with tone-specific style,
  natural pacing, articulation, and restrained dynamics.
- Added Google's descriptive traits for all 30 voices to the Settings selector
  and one short cancellable retry for preview-model HTTP 5xx failures.
- Added a durable Claude rule document with allowed tags, examples, safety
  boundaries, prompt mapping, and physical acceptance checks.

### Verification

- Voice-performance rule harness: 21 assertions pass.
- Gemini streaming harness: 34 assertions pass, including prompt structure,
  voice traits, and bounded server retry.
- Cloud TTS wiring harness: 20 assertions pass.
- Full voice regression suite: all 80 harnesses pass.
- Main, preload, notch, panel, and voice MCP production builds pass.

### Not done, and why

- Automated tests cannot judge whether a laugh, whisper, pause, or vocal smile
  sounds natural through the selected physical speaker. Listening acceptance
  remains required.
- Multi-speaker output and automatic per-emotion voice switching remain out of
  scope; Foxy retains one stable user-selected voice.

## 2026-07-16 — Google Gemini streaming TTS

### Done

- Added an opt-in Google Gemini TTS provider using the exact
  `gemini-3.1-flash-tts-preview` model. The adapter consumes incremental SSE,
  validates the audio contract, and emits bounded mono 24 kHz PCM frames to
  Foxy's existing streaming speaker.
- Added encrypted `google-gemini` credential profiles and exact-model access
  validation. API keys are sent only from the main process in the
  `x-goog-api-key` header; they never enter generic settings, URLs, renderer
  responses, or telemetry.
- Generalized cloud TTS selection so an OpenAI profile can activate only the
  OpenAI adapter and a Gemini profile can activate only the Gemini adapter.
  Both providers now share voice catalog handling, health/circuit telemetry,
  policy-revocation cancellation, remote indicators, and safe local fallback.
- Added a Settings preset for Gemini, an explicit cloud TTS preview toggle, the
  documented Gemini voice list with `Kore` as the default, and a complete setup
  flow that does not require manually editing the settings JSON.
- Preserved the independent assistant-text consent gate, default-off cloud
  feature flag, local Kokoro default, and no-replay boundary after any segment
  audio becomes audible.
- Updated the orchestration design and implementation plan with the exact
  Gemini wire contract, privacy/cancellation/fallback behavior, setup sequence,
  and remaining live acceptance gates.

### Verification

- Gemini provider harness: 26 positive, negative, privacy, fragmentation,
  credential-validation, format, and cancellation assertions pass.
- Cloud wiring, OpenAI regression, provider service, and settings boundary
  harnesses pass.
- Full voice regression suite: all 79 harnesses pass.
- Main, preload, notch, panel, and voice MCP production builds pass.

### Not done, and why

- No real API key was stored or exercised by the automated run. Live synthesis
  would transmit assistant text and consume the owner's external quota, so the
  owner must perform the documented one-turn acceptance test.
- The Gemini model is a preview. Physical voice quality, first-audio latency,
  quota/rate-limit behavior, retention/terms acceptance, and sustained service
  stability remain measured rollout gates.
- No changes were pushed. This work remains in the local repository until the
  owner asks to publish it.

## 2026-07-16 — Headset microphone routing hotfix

### Done

- Verified speaker playback already follows the Windows/Chromium default audio
  output. Hearing Foxy through connected headphones confirms that output leg;
  it did not prove which microphone Chromium had selected.
- Replaced default-input-only capture with headset-aware microphone acquisition
  on the AudioWorklet, legacy foreground, and legacy wake paths. After
  microphone permission unlocks device metadata, Foxy prefers the input paired
  with the active default output by browser `groupId`.
- Added a conservative Windows/Bluetooth fallback that matches product identity
  when a driver omits or splits group IDs. It does not guess for a non-headphone
  output, penalizes microphone arrays, and requests the chosen mic by exact
  device ID.
- Kept the already-live system-default microphone when enumeration or exact
  headset acquisition fails, so routing heuristics cannot make voice capture
  unavailable.
- Debounced device connect/remove events; the shared microphone edge now
  restarts so plugging in a headset while wake mode is active re-evaluates the
  input.
- Added redacted routing diagnostics (`system-default`,
  `paired-output-group`, or `paired-output-label`) to console, audit metadata,
  and the local diagnostics panel. Device labels remain excluded from durable
  behavior audit records.

### Verification

- Device-routing tests cover group pairing, Bluetooth product pairing,
  unrelated-device rejection, exact acquisition, safe fallback, stream
  release, and already-paired behavior.
- Audio-edge, production-wiring, and diagnostics tests cover every capture
  path, device-change re-evaluation wiring, and local routing visibility.
- Windows currently reports both `Headphones (WH-1000XM6)` output and
  `Headset (WH-1000XM6)` input endpoints as present.
- Voice regression suite: all 78 harnesses pass.
- Main, preload, notch, and panel production builds pass.

### Not done, and why

- Automated tests cannot speak into the physical WH-1000XM6 microphone. The
  selected input must be confirmed after restart in Voice Provider Diagnostics
  or the `[VOICE:capture] ... routing=... headset=...` development log, then by
  a short physical recording test.
- Foxy still follows the Windows/Chromium default output rather than overriding
  a user-selected per-application speaker route. No output change was needed
  because headphone playback was already confirmed by the user.

## 2026-07-16 — Conversation remediation Stage 6: release evidence and handoff

### Done

- Updated the orchestration design from a future-state baseline to the current
  implemented architecture, including exact manual/hands-free margins, the
  release-candidate feature profile, automatic rollback behavior, persistent
  read-only model lane, and durable audit location/privacy boundary.
- Updated the implementation plan with a phase 0–11 delivery matrix, the five
  remediation commits, current automated gate, physical acceptance scenarios,
  audit-tail procedure, packaging/ABI notes, and an evidence-based completion
  checklist.
- Kept physical acoustic, live-provider, packaged clean-machine, owner policy,
  canary, and two-stable-release requirements explicit rather than marking
  automated code coverage as general availability proof.

### Verification

- Voice regression suite remains at all 77 harnesses passing.
- Main, preload, notch, panel, and voice MCP production builds remain green.
- Markdown link targets, phase/feature names, and current source-default flag
  values were checked against the repository.

### Not done, and why

- No live cloud credential, model subscription, microphone, speaker, or portable
  package was exercised during the automated handoff. Those tests transmit
  data, consume external service capacity, or require interactive hardware and
  therefore remain explicit owner-run release gates.
- No rollout gate was forced back on after an automatic demotion; the audit must
  identify and resolve the triggering state/provider/echo condition first.

## 2026-07-16 — Conversation remediation Stage 5: response latency

### Done

- Added deterministic, device-local answers for exact current time, date, and
  day questions. These turns do not launch Claude or expose MCP tools, are
  audited as content-free `intent.local` events, and retain automatic
  follow-up listening after the short spoken answer.
- Added a reusable `stream-json` Claude process for normal read-only Haiku
  conversation turns when Foxy has a native Claude executable. The lane keeps
  stdin open between turns, streams each response through a fresh parser, and
  removes repeated CLI/process initialization after the first non-local turn.
- Kept Sonnet turns and every authorized write/tool execution on the existing
  one-shot process path. The reusable lane exposes only the configured
  read-tool allowlist and always blocks all write tools.
- Bound the reusable lane to the active session, current rules/configuration,
  a five-minute idle lifetime, and one in-flight request. Barge-in, timeout,
  configuration changes, application shutdown, pipe errors, and unexpected
  exits all reject current work and tear down the process tree.
- Added content-free `model.lane` lifecycle telemetry with separate events for
  start, reuse, completed turn, intentional stop, and unexpected failure.

### Verification

- Fast-intent tests cover positive clock/date/day requests, ambiguous negative
  queries, zero model calls, audit signaling, and follow-up listening.
- Persistent-process tests prove two turns use the same PID, deltas do not leak
  across turns, barge-in rejects a slow turn, and an unexpected child exit is
  observable without crashing the host process.
- Voice regression suite: all 77 harnesses pass.
- Main, preload, notch, panel, and voice MCP production builds pass.

### Not done, and why

- The first ordinary non-local question still pays Claude startup/network
  latency; the optimization removes repeated startup from following compatible
  turns rather than hiding real provider latency.
- A live Claude subscription smoke and physical microphone/speaker timing check
  remain manual because automated regression uses a protocol-equivalent local
  child fixture and has no interactive audio-device session.

## 2026-07-16 — Conversation remediation Stage 4: correction ownership

### Done

- Changed a hotkey press during `thinking` or `speaking` from cancel-to-idle to
  cancel-and-listen. One press now flushes the old answer, aborts its model/tool/
  TTS generation, and immediately opens a manual replacement recording; the
  next press submits that correction.
- Added a typed abort IPC payload and propagated `preserveCapture` through the
  preload, main cancellation path, and conversation manager. Duplicate renderer
  flushes can no longer tear down the just-opened replacement microphone stream.
- Kept the local mute first and generation invalidation before asynchronous
  provider cleanup, so stale model or TTS output remains quarantined.
- Connected renderer audio diagnostics to the in-memory diagnostics snapshot
  and durable content-free audit. Duplex mode/reason, AEC/headset state, VAD
  state, and speaker underruns are now traceable; device labels remain redacted
  and are not written to the durable audit.

### Verification

- Controller tests cover interruption during wake acknowledgement, normal
  playback, and model thinking; stale completion cannot close replacement
  capture and the second hotkey submits exactly once.
- Conversation-manager coverage verifies explicit barge-in preservation through
  the interruption barrier and final idle settlement.
- Voice regression suite: all 75 harnesses pass.
- Main, preload, and notch production builds pass.

### Not done, and why

- Arbitrary hands-free interruption remains guarded by measured full-duplex/AEC
  qualification to prevent Foxy's own speaker audio from self-triggering. The
  hotkey and wake phrase remain deterministic fallbacks in command/half mode.
- Physical echo, headset, speaker, and microphone validation remains a manual
  test because the automated workspace has no interactive audio-device session.

## 2026-07-16 — Conversation remediation Stage 3: VAD and streaming readiness

### Done

- Wired the `neuralVad` rollout flag to a production, content-free local voice
  activity classifier. It uses an adaptive room-noise floor, speech features,
  attack/release smoothing, and hangover; disabling it resets classifier state
  and keeps RMS endpointing as the deterministic fallback.
- Extended the streaming Whisper cold-start allowance from 30 to 90 seconds for
  slower CPU/model initialization without blocking capture or the UI.
- Added bounded streaming warm-up recovery (2s, 5s, then 15s retries). A turn
  arriving while streaming STT is loading or failed explicitly uses the bounded
  batch fallback, while recovery continues for the next turn.
- Reduced growing-window Whisper churn on long speech: early partials run at a
  one-second interval, then at a three-second interval beyond ten seconds; the
  endpoint still performs a final full-turn transcription.
- Removed the stale 240,000-sample main-process rejection so batch and streaming
  paths now share the 960,000-sample/60-second capture bound.

### Verification

- Local VAD tests cover silence, speech attack, consonant hangover, silence
  release, reset, and invalid/empty input.
- Provider tests cover failed streaming warm-up, supervised restart, circuit
  behavior, framed protocol, bounded recovery wiring, and long-turn limits.
- Voice regression suite: all 75 harnesses pass.
- Main, preload, and notch production builds pass; the Python worker parses
  successfully without producing runtime artifacts.

### Not done, and why

- No microphone audio or transcript content is added to diagnostics; only state,
  timing, provider, and outcome metadata is audited by design.
- Physical microphone/noise calibration and a real slow-model cold start remain
  manual checks because the automated workspace has no audio-device session.

## 2026-07-16 — Conversation remediation Stage 2: user-owned turns

### Done

- Split capture intent into `manual` and `hands-free` triggers across the
  shortcut, wake router, IPC contract, preload, renderer, and controller.
- Made `Ctrl+Shift+V` true push-to-talk: silence never submits the turn; the
  second hotkey owns submission. A 60-second hard safety bound and 15-second
  no-speech cancellation prevent abandoned capture from running forever.
- Replaced the 900 ms/15-second fallback limits with a 3.2-second pause margin,
  15-second dead-air cancellation, and 60-second maximum turn.
- Added adaptive hands-free margins for missing semantic hints, incomplete
  phrases, unstable partial transcripts, and wake-initiated capture. Incremental
  VAD hints no longer erase the conservative no-semantic pause margin.
- Expanded renderer, main, local streaming worker, and cloud STT frame bounds
  from 15 seconds to 60 seconds so policy and transport enforce the same limit.

### Verification

- Endpoint, adaptive endpoint, controller, capture wiring, and streaming wiring
  harnesses cover long speech, 3–4 second pauses, dead air, manual submission,
  hint preservation, and the 60-second safety cap.
- Voice regression suite: all 74 harnesses pass.
- Main, preload, and notch production builds pass.

### Not done, and why

- The VAD probability supplied to the adaptive policy is still the existing
  optional hook, not a production classifier. Stage 3 wires and validates a
  local classifier and hardens streaming-STT readiness separately.
- Live microphone timing remains a manual smoke because the automated test
  workspace has no interactive audio-device session.

## 2026-07-16 — Conversation remediation Stage 1: behavioral audit

### Done

- Added structured, content-free `VOICE` audit records for capture start/end,
  endpoint reason, renderer/main state transitions, playback lifecycle,
  provider operation outcomes, cancellation, and latency spans.
- Added main-process validation and redaction for renderer behavior events.
  Transcript, prompt, raw audio, paths, URLs, credentials, and arbitrary
  payload fields cannot enter the durable behavior audit.
- Added 10 MiB audit-file rotation plus 14-day and 20-file retention bounds so
  continuous wake/voice diagnostics cannot grow without limit.
- Preserved the existing daily audit location and human-readable format while
  adding trace IDs and bounded numeric metadata needed for root-cause analysis.

### Verification

- New audit privacy harness: 5 assertions pass for normalization, rejection,
  content redaction, and unsafe event names.
- Focused controller/frame/audit suites: 40 assertions pass.
- Voice regression suite: all 74 harnesses pass.
- Main, preload, and notch production builds pass.

### Not done, and why

- Endpoint thresholds, long-turn behavior, barge-in, and runtime latency are
  intentionally unchanged in this instrumentation checkpoint. The following
  remediation stages consume these events and change one behavior at a time.

## 2026-07-16 — Two-toggle capture ownership hotfix

### Done

- Split the renderer stop contract into a full stop and a playback-only flush.
  When a new microphone turn interrupts stale speech, Foxy now cancels the old
  audio while preserving the replacement recording instead of silently forcing
  its local controller back to idle.
- Made a full main-process stop release an active recorder and explicitly cancel
  its streamed capture, preventing orphaned microphone streams.
- Changed first-frame ownership so a valid sequence-zero frame supersedes and
  cancels any stale capture accumulator. A leaked prior stream can no longer
  accumulate until `activeStreams=2` rejects the user's next turn.
- Added an eight-second playback-start acknowledgement watchdog. Lost renderer
  IPC can no longer leave the authoritative state stuck in `speaking`
  indefinitely.
- Added an end-to-end controller/manager regression for the reported sequence:
  stale speaking state, first hotkey, first audio frame, old-playback flush,
  second hotkey, exactly one stream end, and processing state.

### Verification

- Exact two-toggle orchestration regression: 8 assertions pass, including one
  stream end, zero healthy-flow cancellations, and one microphone release.
- Focused controller, conversation-manager, and frame-wiring suites: 82
  assertions pass.
- Voice regression suite: all 73 harnesses pass.
- TypeScript and production bundles: main, preload, notch, panel, and voice MCP
  build successfully.

### Not done, and why

- A physical microphone and global-hotkey smoke test remains manual because the
  automated workspace has no interactive audio-device session. The exact
  cross-process state sequence is covered by the new deterministic harness.

## 2026-07-16 — Streaming Whisper pipe crash hotfix

### Done

- Added persistent error handling for both streaming and batch Whisper child
  `stdin` sockets. An asynchronous Windows `EPIPE` now fails the active STT
  operation without becoming an unhandled event that terminates Electron.
- Reset the framed-worker supervisor after a pipe failure so the next turn
  starts a fresh local Whisper worker and the current turn can follow its
  bounded batch-fallback path.
- Kept live VAD/STT frame delivery running after the renderer's bounded batch
  compatibility buffer reaches capacity. Capacity is reported once per
  recording instead of flooding the renderer/audit log every 20 milliseconds.
- Added a simulated second-turn `EPIPE` recovery regression and long-capture
  frame-delivery coverage.

### Verification

- Focused crash/capture suites: 70 assertions pass across AudioWorklet capture,
  framed Whisper supervision, and the streaming STT adapter.
- Voice regression suite: all 72 harnesses pass.
- TypeScript and production bundles: main, preload, notch, panel, and voice MCP
  build successfully.

### Not done, and why

- Live child-process failure injection during a physical microphone turn was
  not run because this workspace has no interactive audio-device session.

## 2026-07-16 — Shared wake/foreground capture hotfix

### Done

- Rebased the process-wide AudioWorklet frame sequence and timestamp for each
  foreground recording. Wake listening and natural barge-in can now keep the
  shared microphone edge alive without causing a new push-to-talk stream to be
  rejected because its first worklet frame is greater than zero.
- Started the authoritative `listening` state from the first validated capture
  frame and reused that turn/trace when the final transcript arrives. The
  recording indicator now appears during streamed capture instead of waiting
  until transcription completes.
- Settled the authoritative state on empty transcripts, invalid/cancelled
  streams, and transcription failures so capture errors cannot strand the UI.
- Added regression coverage for foreground recording beginning at shared-edge
  frame 417, capture-to-transcript turn identity, capture cancellation, and
  production frame wiring.

### Verification

- Focused capture suites: 85 assertions pass across the AudioWorklet edge,
  conversation manager, and frame IPC wiring.
- Voice regression suite: all 72 harnesses pass.
- TypeScript and production bundles: main, preload, notch, panel, and voice MCP
  build successfully.

### Not done, and why

- A physical wake-plus-push-to-talk microphone test remains manual because the
  test workspace has no interactive audio-device session.

## 2026-07-16 — Voice orchestration rollback hotfix

### Done

- Made the renderer's `playback.started` acknowledgement idempotent when
  `speech.segment_planned` has already moved the authoritative state to
  `speaking`. Healthy playback no longer creates a false state violation or
  automatically disables `eventOrchestration`.
- Made an enabled-to-disabled orchestration transition flush playback,
  invalidate the active generation, cancel STT/TTS, and abort the in-flight
  brain turn before the legacy path becomes authoritative. A reply from the
  rolled-back turn can no longer become audible later.
- Added regression coverage for both the duplicate playback-start sequence and
  production rollback cancellation wiring.

### Verification

- Voice regression suite: all 72 harnesses pass, including 31 conversation
  manager assertions and the production rollback-cancellation wiring check.
- TypeScript and production bundles: main, preload, notch, panel, and voice MCP
  build successfully.

### Not done, and why

- Live microphone/speaker validation remains a manual check because this
  workspace has no interactive audio-device session.

## 2026-07-16 — Voice Agent Phase 11: hybrid selection, observability, and rollout

### Done

- Added a deterministic hybrid selector that first enforces privacy, consent,
  enterprise/user policy, credentials, network, required language/streaming/
  cancellation capability, health, and circuit state; it then scores explicit
  preference, warm state, device pressure, recent latency/error rate, and
  estimated operation cost. The result is pinned for the turn/generation and
  automatic selection has its own default-off rollout flag.
- Added circuit identity per provider, credential-profile revision, and STT/TTS
  leg. Authentication opens immediately, quota/rate-limit failures are
  weighted, retry-after is honored, and half-open health probes run only while
  the conversation is idle. Credential rotation receives a new circuit
  identity without mutating profile data.
- Added a two-attempt per-operation fallback budget with a visited-provider
  set. Local fallback follows its explicit policy; cloud fallback is impossible
  without both the cloud-fallback setting and exact leg consent. STT produces
  one final transcript, and TTS fallback remains before the first emitted/
  potentially audible frame so speech is not duplicated.
- Added a local content-free diagnostics store for turn/state waterfalls,
  selection and fallback reasons, provider health/circuit/warm state, latency,
  error rate, cancellation/late-output counters, cloud bytes/audio duration/
  usage/cost, AEC/headset/duplex state, device label, speaker underruns, and
  rollout state. Redaction removes bearer/query/key material, emails, paths,
  and control characters; audio, transcript, prompt, response, and tool content
  are never accepted by the store.
- Added a live diagnostics panel with active STT/TTS locality, credential
  profile status, provider health and circuit, warm/cold state, last latency,
  fallback reason, audio device/AEC/headset/duplex status, rollout cohort, and
  last-turn waterfall. A user can enable enhanced local diagnostics for ten
  minutes; it expires automatically and exposes no credential read API.
- Added stable local canary cohorts and rolling safety thresholds. The rollback
  controller can only turn affected flags off on state violations, privacy/
  credential anomalies, repeated post-cancel output, provider crash loops,
  echo self-trigger, SLO regression, or bound-permission anomalies. It never
  auto-enables a feature or mutates provider settings, encrypted credentials,
  conversation history, or user content.
- Kept local/local and the legacy local push-to-talk route available: every new
  Phase 11 behavior remains behind existing rollout gates, and
  `autoProviderSelection` defaults off.

### Verification

- Phase 11 focused suites: 187 assertions pass across the selector matrix and
  property invariants, profile/leg circuit transitions, fallback loops and
  budgets, redaction/diagnostic expiry, rollback scope, production wiring, and
  a virtual eight-hour/28,800-turn soak with offline periods, CPU/memory
  pressure, quota failures, credential rotations, consent/policy changes, and
  repeated provider switching at turn boundaries.
- TypeScript and production bundles: main, preload, notch, panel, and voice MCP
  build successfully.
- Voice regression suite: all 72 harnesses pass, including positive/negative
  flows, cancellation, late-output quarantine, cloud consent, local fallback,
  permission binding, latency, packaged worker resolution, and prior behavior.

### Not done, and why

- A physical eight-hour microphone/speaker soak and acoustic ear test were not
  run in this non-interactive workspace. The deterministic virtual soak covers
  orchestration lifetime and fault transitions; real device drift, thermal
  behavior, and room echo still require the release-lab matrix.
- A clean Windows VM portable local/local turn and live cloud STT/TTS cohorts
  were not run here because they require packaged-machine control and secure
  disposable provider credentials. Offline contract/fake-server tests and
  packaged-resource resolution remain green without transmitting user data.
- Two stable release cycles and commercial cloud privacy/latency/reliability/
  cost gates cannot be claimed from one implementation session. All canary,
  visibility, and automatic rollback mechanisms are implemented, but automatic
  provider selection and cloud/natural-barge cohorts remain default-off until
  those operational gates are completed.
- The rollback controller is deliberately local and fail-safe; Foxy has no
  renderer-controlled remote-config channel that can turn a feature on. A
  signed fleet rollout service may supply cohort percentages later, but it must
  preserve this one-way local kill-switch rule.

## 2026-07-16 — Voice Agent Phase 10: structured tool policy and permissions

### Done

- Added an application-owned tool registry for Foxy's local read tools, the
  known Slack/Notion/Azure DevOps read surface, and every known voice write.
  Registrations carry version, bounded JSON schema, connector/account, risk,
  sensitivity, semantics, idempotency, timeout, cancellation, redaction, and an
  application-built human preview.
- Added canonical JSON normalization with stable SHA-256 invocation/argument/
  preview hashes, depth/size/property limits, prototype-pollution protection,
  non-finite rejection, and fail-closed handling for unknown or changed tools.
- Added a policy evaluator outside the model for local, external, sensitive,
  reversible-write, destructive, and prohibited classes. The new
  `structuredTools` migration flag defaults off; a disabled connector/profile
  or destructive action cannot be broadened by prompt text.
- Added 30-second, single-use permission records bound to principal, session,
  proposal turn, cancellation generation, profile revision, tool/version,
  normalized arguments, application preview, expiry, and nonce. Mutation,
  decline, timeout, interruption, context change, concurrent prompts, replay,
  and double approval invalidate or reject authority.
- Added an authorization/idempotency ledger. It records start before dispatch,
  prevents duplicate completed writes, permits retry only after a known
  not-applied outcome for an idempotent registration, requires reconciliation
  for unknown outcomes, bounds deadlines, quarantines late results, sanitizes
  output, and emits content-free audit metadata.
- Replaced boolean `allowWrites` with an internal authorization object. Normal
  Claude turns expose only registered read tools; an approved turn exposes one
  exact registered write. A per-launch-token loopback `PreToolUse` hook verifies
  the actual tool name, version, session, and arguments before the connector can
  run and reports post-tool success/failure for reconciliation.
- Kept `[CONFIRM]` only as a migration display envelope. Strict proposal JSON is
  validated and rendered from registry data; legacy prose can still be spoken,
  but a subsequent unbound “yes” cannot expose or execute any write. Authorized
  write failures never use the legacy batch retry.

### Verification

- Phase 10 focused suites: 161 assertions pass for registry metadata, schema
  rejection, policy classes, mutation, replay, wrong principal/session/turn/
  generation/profile, expiry, concurrent prompts, double yes, exact hook
  matching, idempotent retry, unknown-outcome reconciliation, bounded timeout,
  interruption quarantine, result redaction, injection attempts, and legacy
  confirmation compatibility.
- TypeScript: main, preload, and full renderer configurations pass.
- Voice regression suite: all 66 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- No live write was executed against a real Slack, Notion, or Azure DevOps
  account. The deterministic hook/router tests prove zero unauthorized or
  duplicate dispatch under injected faults without causing external side
  effects; a disposable connector tenant is still required for live E2E.
- Vendor-managed Claude MCP connectors do not expose their full live schemas to
  Foxy's process. Their catalog entries therefore enforce bounded JSON plus
  exact invocation binding; field-level schemas should be tightened when a
  versioned connector manifest is available. Unknown tool names still fail
  closed through explicit Claude read/write allowlists.
- Destructive tools remain denied because Foxy has no registered destructive
  voice tool or completed visual re-authentication surface. This is deliberate:
  spoken approval never substitutes for the required visual review.
- Structured writes remain default-off for rollout. Enabling the flag changes
  only whether a validated reversible write may reach bound confirmation; it
  never restores the removed boolean write-authority path.

## 2026-07-16 — Voice Agent Phase 9: measured duplex and natural barge-in

### Done

- Added a duplex governor that correlates timestamped speaker render energy
  with microphone frames and tracks residual echo probability, an ERLE proxy,
  clipping, applied echo cancellation, headset status, and device changes. It
  exposes conservative `half`, command-only `command`, and qualified `full`
  modes; natural barge-in remains independently default-off.
- Added calibration and promotion/demotion policy. Full duplex requires the
  feature flag, AudioWorklet edge, applied AEC, and either a headset or clean
  acoustic samples. Echo leakage, missing AEC, or a device change demotes
  immediately and blocks rapid re-promotion.
- Implemented duck-then-accept: probable independent near-end speech ducks the
  bounded speaker after two frames, but arbitrary interruption is accepted
  only after sustained speech in full mode. Command mode retains exact
  stop/wake behavior and half mode suppresses listening during playback.
- Bound accepted barge-in to one interruption path that flushes the renderer
  first, advances generation synchronously, then aborts capture, STT, LLM,
  provider TTS, and unified speech. Replacement audio continues through the
  shared local edge without waiting for remote shutdown.
- Added a generation quarantine around streamed deltas and completed brain/tool
  results. Work that settles after cancellation cannot feed speech, retry via
  the batch path, or produce a spoken error in the replacement turn. Late
  provider audio remains rejected by existing generation checks.
- Added device-profile propagation, speaker gain ramps, playback-time wake
  metadata, full-mode stop-then-ask routing, and main-process revalidation of
  the natural-barge-in flag so renderer data alone cannot enable it.

### Verification

- Phase 9 focused suites: 140 assertions pass across acoustic qualification,
  double-talk, duck/accept timing, echo demotion, device changes, wake routing,
  speaker gain, audio-edge metadata, cancellation wiring, generation
  quarantine, and silent superseded-result handling.
- TypeScript: main, preload, and full renderer configurations pass with
  `--noEmit` during focused verification.
- Voice regression suite: all 62 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- The automated acoustic corpus uses deterministic energy/correlation samples;
  no physical speaker/microphone, Bluetooth, or headset matrix was available.
  The reported ERLE value is intentionally an envelope-energy proxy, not a
  calibrated laboratory echo measurement. Hardware qualification remains a
  rollout gate.
- Full duplex is not globally enabled. It requires both the default-off flag
  and per-session acoustic qualification, while command mode remains the safe
  default and half mode is forced when applied AEC cannot be confirmed.
- Provider abort timing is bounded by immediate local mute and generation
  rejection rather than assuming remote cancellation is fast. Phase 11 adds
  cohort telemetry and automatic rollback before broader enablement.

## 2026-07-16 — Voice Agent Phase 8: opt-in cloud TTS

### Done

- Added an OpenAI Speech provider adapter using `gpt-4o-mini-tts` and streamed
  24 kHz PCM. It sends exactly one sanitized speakable segment plus bounded
  voice/prosody metadata, authenticates only in main, aligns fragmented PCM,
  bounds response size, emits normalized frames/usage, types provider errors,
  and aborts the request/reader on cancellation.
- Required the independent `cloudTts` flag, unified speaker, explicit
  assistant-text consent, non-local preference, a selected OpenAI TTS profile,
  and valid credential state. Cloud TTS remains default-off and cannot inherit
  cloud STT consent.
- Added conservative segment fallback: a cloud failure before any provider
  frame may synthesize the whole segment with local Kokoro when policy allows;
  after the first cloud frame, fallback is forbidden so audible speech cannot
  repeat. Synchronous circuit-open failures are covered by the same boundary.
- Extended the bounded Web Audio speaker to decode aligned PCM16/float frames
  directly into `AudioBuffer`s while retaining WAV support, queue limits,
  crossfades, generation flush, and duplicate suppression.
- Added a TTL/configuration-revision voice catalog cache, declared OpenAI voice
  metadata and `coral` default, saved-voice validation, and a user notification
  when a removed saved voice is replaced. Catalog metadata is fetched/created
  only when cloud TTS is selected.
- Added an active “cloud voice” indicator and explicit AI-generated voice
  disclosure. Profile/consent/flag revocation aborts the active unified cloud
  speech turn and discards late frames.

### Verification

- Phase 8 focused suites: 72 assertions pass for fragmented PCM, payload
  minimization, consent/no-network denial, auth failures, cancellation,
  late-data rejection, pre/post-commit fallback, voice cache TTL/revision,
  removed-voice handling, raw PCM playback, and production wiring.
- TypeScript: main, preload, and full renderer configurations pass with
  `--noEmit`.
- Voice regression suite: all 58 harnesses pass. One existing Windows temp-file
  rename race failed once, then the affected harness and complete suite passed
  cleanly on immediate rerun.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- No live provider call or commercial voice-quality evaluation was run because
  Foxy does not read provider credentials from environment variables. Account
  retention/region, current pricing/quota, voice rights, physical-device first-
  audio latency, and naturalness remain explicit rollout gates.
- The fallback boundary deliberately treats the first provider frame as
  potentially audible. A renderer playback acknowledgement could permit a
  slightly wider fallback window, but the stricter boundary prevents duplicate
  speech even under delayed IPC or playback telemetry.
- Cloud TTS does not enable natural barge-in. Phase 9 qualifies duplex behavior
  from acoustic render/microphone measurements before arbitrary interruption.

## 2026-07-16 — Voice Agent Phase 7: opt-in cloud STT

### Done

- Selected OpenAI Realtime as the first cloud STT implementation and recorded
  the decision in the orchestration source of truth. The adapter uses an
  authenticated main-process WebSocket, `gpt-realtime-whisper`, 24 kHz mono
  PCM, manual endpoint commit, bounded input/backpressure, and normalized
  partial/stable/revision/final output.
- Required the independent `cloudStt` flag, explicit microphone-audio consent,
  a selected OpenAI STT profile, and successful credential validation before
  any socket can be created. The feature remains default-off and local
  preference always wins.
- Started cloud upload only from the first accepted push-to-talk frame. Wake
  candidate transcription remains local before wake acceptance; no ambient
  buffer, transcript, provider response body, or authorization value is logged.
- Added an active cloud-microphone indicator, immediate transport cancellation
  on barge-in or policy revocation, late-output rejection, typed
  auth/rate/quota/network/protocol failures, and exact-once bounded local batch
  replay only when local fallback policy permits it.
- Added encrypted-profile credential validation through the selected HTTPS
  gateway origin, public cloud capability reporting, and metadata-only usage
  telemetry. Added an internal-only, explicit-consent shadow evaluator whose
  primary result remains authoritative and whose output is numeric only.

### Verification

- Phase 7 focused suites: 50 assertions pass across adapter protocol,
  resampling, consent denial/no-network proof, validated-profile gating,
  malformed response, rate limiting, cancellation, credential validation,
  wiring/privacy, and shadow comparison.
- TypeScript: main, preload, and full renderer configurations pass with
  `--noEmit`.
- Voice regression suite: all 54 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- A live OpenAI call is intentionally excluded from default offline CI and was
  not run because no user credential is read from environment variables. The
  fake transport contract covers deterministic protocol behavior; account
  region, retention terms, live quota/pricing, language quality, and physical
  microphone latency remain rollout gates for an explicitly configured cohort.
- `npm install` reported pre-existing/transitive audit findings (2 low, 3
  moderate, 14 high, 2 critical). No broad dependency upgrade or automatic
  audit fix was performed because that could introduce unrelated breaking
  changes; dependency remediation remains separate security work.
- Cloud TTS is still disabled and unimplemented in this phase. Phase 8 adds it
  independently so STT consent can never imply assistant-text transmission.

## 2026-07-16 — Voice Agent Phase 6: unified TTS and speaker pipeline

### Done

- Added a provider-neutral response segmenter that owns tone-tag handling,
  confirmation gating, markdown/speakable filtering, incremental sentence and
  long-clause release, and bounded final flushing. Confirmation/tool-hidden
  content never reaches a synthesis provider.
- Added a unified segment pipeline that sends each speakable segment through
  the selected registry TTS adapter and emits normalized turn/generation,
  segment ID/sequence/final, encoding, sample-rate, channel, duration, and
  timestamp metadata. Segment completion is separate from turn completion.
- Routed Kokoro through the unified pipeline when `unifiedSpeaker` is enabled;
  the flag stays default-off and independent. One-shot Kokoro payloads now also
  carry normalized metadata, while the legacy sentence stream is unchanged
  when the flag is off.
- Replaced per-chunk `Audio` elements on the feature-on path with a bounded,
  scheduled Web Audio speaker. It decodes in order, uses low/high watermarks,
  short gain crossfades, reports underruns and render-reference timing/energy,
  suppresses duplicate/out-of-order segments, and acknowledges flush only
  after scheduled sources are synchronously stopped.
- Bound unified synthesis to the current generation. Abort before or after the
  first frame discards late provider output, old-generation audio is stopped on
  reset, and completion/first-audible callbacks fire at most once.
- Changed smart acknowledgements from timer-only behavior to a recent measured
  first-audio prediction gate. Cached local acknowledgements remain available
  but do not play when meaningful speech is predicted to arrive first.

### Verification

- New Phase 6 suites: 50 assertions pass for tone/confirmation/speakable
  gating, punctuation and long-clause release, normalized frame order,
  segment-vs-turn finalization, acknowledgement prediction, abort suppression,
  decode/capacity faults, watermarks, crossfade, render reference, exact-once
  completion, and feature wiring.
- Updated chunk queue: 23 assertions pass including duplicate segment and
  unseen out-of-order suppression. Legacy speech pipeline: 27 assertions pass.
- TypeScript: main and full renderer configurations pass with `--noEmit`.
- Voice regression suite: all 51 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- The automated speaker uses deterministic fake `AudioContext` timing. Actual
  WASAPI device latency, Bluetooth underruns, output-device changes, and
  acoustic crossfade quality remain part of the manual hardware matrix.
- Compressed cloud audio decoding is represented by the normalized contract;
  only WAV is accepted by the local rollout path. Phase 8 adds an approved
  cloud format/decoder after provider review.
- Natural arbitrary-speech barge-in is not enabled by this speaker change.
  Phase 9 first consumes the render reference and qualifies acoustic sessions.

## 2026-07-16 — Voice Agent Phase 5: streaming local STT

### Done

- Added a persistent, versioned, newline-framed Whisper protocol with bounded
  `initialize`, `health`, `start`, `audio`, `endpoint`, `cancel`, and `shutdown`
  commands plus sequenced partial/final/error results. The supervisor validates
  every message, handles fragmented output and stdin backpressure, isolates
  stale process generations, supports post-endpoint cancellation, and can
  restart without letting an old child poison the replacement.
- Extended the packaged Python worker with in-memory 20 ms float32 audio input,
  background growing-window inference, partial results while capture continues,
  one final after endpoint, and cancellation that discards late inference. The
  legacy path-line batch protocol remains available for compatibility.
- Added transcript stability normalization with partial, stable, explicit
  revision, and final events. Stable prefixes cannot shrink silently, malformed
  or oversized results fail closed, provider sequences must advance, and only
  one final can cross the adapter boundary.
- Added a bounded async frame bridge from main-process IPC to local streaming
  STT. Streaming requires both `audioWorkletCapture` and `streamingStt`; flags
  remain default-off. Partial content stays in process and only stability,
  revision, and incomplete-phrase metadata reaches renderer endpointing.
- Added exact-once batch fallback. The current turn's bounded in-memory frames
  can be assembled after a pre-final streaming failure; cancellation never
  replays them, a streaming final never constructs the full PCM copy, and the
  fallback result enters the conversation only once. No diagnostic audio is
  persisted.
- Wired non-warming health, voice-enabled warm-up, metadata-only latency/error
  logs, generation abort, shutdown disposal, and the packaged worker resource
  through the existing provider registry.

### Verification

- Phase 5 focused suites: 78 assertions pass for fragmented/malformed protocol,
  initialize/health framing, restart isolation, cancellation after endpoint,
  partial latency, stable-prefix revision, duplicate-final rejection, bounded
  frame pressure, replay boundaries, exact-once fallback, and privacy-safe
  telemetry/wiring.
- Python 3.11 `py_compile` passes for the packaged worker.
- TypeScript: main, preload, and full renderer configurations pass with
  `--noEmit`.
- Voice regression suite: all 47 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass;
  the worker remains declared as an application extra resource.

### Not done, and why

- Physical-device first-partial/final SLO and WER comparison still require the
  documented supported-hardware corpus. Deterministic tests prove partials are
  emitted before endpoint and that timing is measured, but they cannot claim a
  microphone/CPU benchmark that was not run in this environment.
- The framed implementation keeps faster-whisper as the selected incremental
  engine to minimize model and packaging change. A native/ONNX replacement is
  deferred unless the hardware corpus shows this transport misses its targets.
- Streaming STT is still an independent default-off rollout flag. Phase 11
  owns cohort enablement and automatic rollback after duplex, provider, and
  soak gates exist.

## 2026-07-16 — Voice Agent Phase 4: real-time renderer audio edge

### Done

- Added a production AudioWorklet that normalizes microphone input to monotonic
  20 ms, mono 16 kHz frames and transfers each 320-sample buffer to the renderer.
  It has a 32-frame in-flight ceiling, explicit acknowledgements, drop counts,
  clipping counts, and a silent output path so capture never echoes locally.
- Added one shared microphone edge for foreground and opt-in wake capture with
  echo cancellation/noise suppression constraints, permission denied/revoked,
  device change/removal, processor failure, and isolated subscriber events.
  Wake retains local gating, playback-state tags, and a bounded two-second
  pre-roll while avoiding a competing microphone stream when the flag is on.
- Added a recorder-compatible AudioWorklet facade with a 750-frame/1 MiB batch
  ceiling, overflow accounting, stop-during-start cleanup, streaming frame
  delivery, optional local VAD probability injection, and compatibility PCM
  assembly only when explicitly requested.
- Added dedicated frame/end/cancel IPC. Feature-on capture streams timestamped
  frames immediately and performs no renderer full-turn copy. Main validates
  ordering/schema/trace identity and holds a bounded compatibility accumulator
  for current batch Whisper; sequence gaps and capacity drops are observable.
- Added adaptive endpointing over the current RMS signal with a learned noise
  floor, optional neural VAD probability, streaming-STT stability/incomplete
  phrase hooks, wake margin, dead-air cancellation, and the unchanged 15-second
  cap. The fixed endpoint remains the independent flag-off kill switch.
- Added deterministic recovery for permission revocation, device removal, and
  processor failure so the controller cannot remain stranded in `recording`.
  The legacy ScriptProcessor recorder and legacy full-turn IPC remain unchanged
  while `audioWorkletCapture` is off.

### Verification

- Audio-edge suite: 35 assertions pass for 48/44.1 kHz normalization, exact
  frame/timestamp order, clipping, bounded overflow, first-phoneme retention,
  streaming drain, start/stop races, shared acquisition, acknowledgements,
  permission/device/processor events, and transferable worklet packaging.
- Adaptive-endpoint suite: 12 assertions pass for noise-floor learning, current
  silence margin, neural speech, incomplete/unstable phrase margins, wake mode,
  dead-air cancellation, and the hard cap.
- Main frame-accumulator suite: 23 assertions pass for bounded assembly,
  sequence gaps, schema rejection, ordering, path-safe traces, capacity, and
  cancellation/late-frame rejection.
- Controller streaming suite: 10 assertions pass for incremental frames,
  metadata-only end, no legacy PCM copy, no-speech cancellation, and device
  loss. Existing endpoint suite now has 14 passing assertions.
- Shared-wake suite: 7 assertions pass; runtime and IPC wiring suites add 21
  assertions for default-off selection, fixed/legacy kill switches, bounded
  pre-roll, dedicated channels, and main feature gating.
- TypeScript: main, preload, and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 41 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass;
  `voice-capture-worklet.js` is present in the packaged notch output.

### Not done, and why

- The batch Whisper provider consumes the bounded frame set only after endpoint.
  Phase 5 changes the local worker protocol to emit partial/stable/final results
  while these frames are arriving.
- A neural VAD can now be injected and tested through the endpoint hint contract,
  but no heavyweight neural model is bundled or enabled yet; adaptive RMS is
  the production feature-on baseline.
- Real microphone permission prompts, USB/Bluetooth removal, acoustic echo, and
  packaged worklet loading require the manual hardware matrix. Deterministic
  mocks and production bundling are the automated gate for this checkpoint.

## 2026-07-16 — Voice Agent Phase 3B: supervised provider registry

### Done

- Added a main-process provider registry keyed by stable STT/TTS IDs with
  defensive capability/health snapshots and lazy `installed`, `loading`,
  `warm`, and `failed` lifecycle state. Registration and startup health checks
  never load an expensive model while voice is disabled.
- Added coalesced warm-up, type-safe leg lookup, supervised worker restart,
  consecutive-failure accounting, configurable open/cooldown/half-open circuit
  state, and mandatory health probes before a half-open provider can serve a
  user turn. Caller cancellation does not count as provider failure.
- Wired current local Whisper and Kokoro adapters into the registry. With the
  orchestration flag off, transcription and synthesis still call the exact
  legacy functions; with it on, batch STT, one-shot TTS, and streaming TTS are
  selected by the configured registry IDs.
- Added generation-bound abort controllers for registry STT and one-shot TTS,
  so barge-in and stop invalidate pending provider work before late output can
  be delivered. Existing sentence-stream abort remains attached to the speech
  pipeline.
- Added non-warming startup health, voice-enabled-only warm-up, typed streaming
  Kokoro failures, metadata-only provider telemetry/state logs, failure
  reporting for compatibility streaming, and registry disposal on app quit.

### Verification

- Provider-registry suite: 29 assertions pass for lazy startup, non-warming
  health, warm-up coalescing, leg safety, success, worker crash/restart, circuit
  open/cooldown/half-open/reopen/close, cancellation, snapshots, and disposal.
- Local-adapter suite: 37 assertions pass, including batch TTS telemetry and
  content-free metrics.
- Runtime-wiring suite: 14 assertions pass for stable registration, legacy flag
  paths, registry paths, enabled-only warm-up, startup health, and shutdown.
- TypeScript: main and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 34 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- Registry selection is intentionally local/local in this phase. Cloud
  providers, consent-bound selection, and per-leg fallback arrive only after
  the local contracts and real-time audio edge are stable.
- Batch Whisper remains the selected STT implementation; streaming STT is Phase
  5. The registry already accepts streaming providers without changing the
  conversation manager.
- The feature flag remains default-off pending the later latency, duplex, soak,
  and rollout gates, so existing users retain the baseline path.

## 2026-07-16 — Voice Agent Phase 3A: local provider adapters

### Done

- Added the batch `LocalWhisperBatchAdapter` with stable capabilities, 16 kHz
  mono PCM normalization, ordered frame validation, a single normalized final,
  numeric input usage, privacy-safe telemetry, and typed local-model failures.
- Made Whisper cancellation effective while input is arriving and while the
  current non-preemptible Python transcription is running. The adapter returns
  cancellation immediately and generation owners can discard the late result.
- Moved Whisper warm-up, restart, health, and disposal behind the adapter
  lifecycle. Hardened the existing worker so process errors, exits, write
  failures, and disposal reject all pending requests instead of hanging them,
  and temporary PCM files are removed in a `finally` block.
- Added the `LocalKokoroAdapter` over both current batch and sentence-streaming
  APIs. It preserves voice/speed and WAV bytes while emitting ordered normalized
  frames, one final marker, aggregate output usage, typed failures, and prompt
  abort propagation to the underlying stream.
- Split browser/Windows speech synthesis into a dedicated degraded adapter.
  Its capabilities explicitly report no frame observability, no cancellation
  acknowledgement, and no full-duplex eligibility; the existing renderer TTS
  class now delegates fallback commands to it while retaining WAV playback.

### Verification

- Local-provider adapter suite: 35 assertions pass for stable capabilities,
  PCM aggregation, final transcript normalization, warm-up idempotency, input
  and inference cancellation, WAV order/identity/finalization, aggregate usage,
  batch compatibility, stream abort, system fallback, and privacy-safe metrics.
- TypeScript: main and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 32 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- The adapters are exported but not selected by `main.ts` yet. Phase 3B adds a
  supervised registry, circuit state, startup health, and feature-flagged lookup
  as one independently testable selection checkpoint.
- Whisper remains batch-only and its Python request itself is not preemptible;
  Phase 5 introduces a truly streaming worker protocol. This phase guarantees
  immediate caller cancellation and safe late-result dropping.
- Physical microphone, speaker, and packaged-model smoke tests remain manual
  hardware gates; deterministic tests cover the adapter boundaries here.

## 2026-07-16 — Voice Agent Phase 2B: ConversationManager compatibility facade

### Done

- Added the main-process `ConversationManager` as the single authoritative
  owner of the six production voice states. Commands are serialized, reducer
  effects are executed in order, and cancellation generation is advanced
  before downstream work can publish late output.
- Added a default-off compatibility facade around the existing `VoiceSession`.
  With orchestration disabled it delegates directly to the legacy path; when
  enabled it preserves current wake, session, intent, fallback, and streaming
  behavior while routing lifecycle decisions through the manager.
- Added renderer-safe state snapshots and a deterministic mapping from the six
  authoritative states to the existing visual states. The renderer subscribes
  to state changes and pulls a snapshot on startup so reloads cannot invent a
  second state machine.
- Added explicit renderer playback acknowledgements for started, completed,
  and flushed audio. A local playback flush now closes the authoritative turn
  instead of leaving the main process stuck in `speaking`.
- Connected speech planning at the actual filtered speech-pipeline output edge,
  not raw model deltas, so hidden reasoning and tool syntax cannot falsely
  enter the speaking state.
- Kept invalid-transition diagnostics metadata-only and content-free, while
  exposing bounded counters and trace/session/turn identity for investigation.

### Verification

- Conversation-manager suite: 28 assertions pass for compatibility delegation,
  positive turns, interruption, generation advance, scoped cancellation,
  synthetic speech, renderer flush, invalid events, and disposal.
- Renderer state-authority suite: 16 assertions pass for complete state mapping,
  IPC pull/push wiring, flag gating, and local-state suppression.
- Existing controller suite: 14 assertions pass, including playback started,
  completed, and flushed acknowledgements.
- TypeScript: main, preload, and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 31 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- Whisper, Kokoro, and system-speech behavior still use their current concrete
  implementations. Phase 3 wraps them in provider contracts only after the
  orchestration boundary is independently stable.
- The orchestration flag remains default-off for compatibility. Later rollout
  phases will enable it progressively after local-provider, fallback, latency,
  and soak gates pass.
- Tool execution is represented by typed manager events but current text-model
  tool syntax is not yet routed through the structured permission/tool path;
  that belongs to the dedicated tool-router phase.

## 2026-07-16 — Voice Agent Phase 2A: event bus, reducer, and cancellation tree

### Done

- Added the versioned `VoiceEvent` envelope and full production event catalog
  with session/trace/turn/generation identity, ingress sequence, monotonic/wall
  timestamps, producer, privacy class, and bounded object payload.
- Added runtime schema validation for event identifiers, enums, time, sequence,
  nesting, field/array/string limits, and forbidden bulk PCM/audio bytes. Audio
  events carry bounded frame references and metadata rather than raw samples.
- Added a per-session ordered event bus with unique subscribers, optional kind
  filters, bounded mailboxes, critical-event backpressure, lossy diagnostic
  accounting, observer-failure isolation, drain support, and per-subscriber
  delivery/drop/error statistics.
- Added the pure reducer for exactly `idle`, `listening`, `thinking`,
  `executing_tool`, `speaking`, `interrupted`. I/O is represented as explicit
  effects; invalid transitions emit a violation, abort/flush, and return safe
  idle. Stale generations are dropped and non-cancellable old tool results are
  quarantined.
- Added bounded metadata-only transition history and deterministic effects for
  capture, model, tool, playback, follow-up, interruption, cancellation, and
  state-change publication.
- Added a generation cancellation tree with root-first child scopes for STT,
  model, individual tools, TTS, and playback. Generation advances before
  synchronous abort callbacks, duplicate child scopes replace safely, late
  outcomes are rejected, non-cancellable outcomes are counted, and disposal is
  terminal and idempotent.

### Verification

- Event-bus suite: 12 assertions pass for concurrent ordering, bounded lossy
  queues, critical backpressure, duplicate sequence, payload limits, PCM
  rejection, and observer error isolation.
- Reducer suite: 1,020 assertions pass across required transitions,
  interruption ordering, stale generations, invalid-state recovery,
  quarantine, and 500 seeded randomized event/race steps.
- Cancellation suite: 27 assertions pass for scoped abort, generation ordering,
  replacement, current-context checks, quarantine, traversal rejection, and
  terminal disposal.
- TypeScript: main, preload, and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 29 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- The event bus and reducer are not connected to the shipped `VoiceSession` in
  this checkpoint. Phase 2B adds `ConversationManager` and the compatibility
  flag only after these pure invariants are independently stable.
- Renderer state derivation/rehydration and live effect execution remain Phase
  2B. Existing voice orchestration is unchanged while the feature flag is off.
- PCM transport remains on the current dedicated voice IPC until the bounded
  audio edge phase; this commit only prevents PCM from leaking onto the generic
  metadata bus.

## 2026-07-16 — Voice Agent Phase 1D: privileged provider IPC and setup UI

### Done

- Added a main-process `VoiceProviderService` that is the privileged boundary
  for redacted provider status, provider-policy updates, profile lifecycle,
  credential rotation/testing, and future provider-worker credential
  resolution.
- Added dedicated IPC handlers and narrow preload methods for provider status,
  settings reset/update, and profile list/create/update/rotate/delete/test.
  There is deliberately no renderer credential read-back method; IPC errors are
  normalized without response bodies, submitted values, or unknown exceptions.
- Enforced profile/leg compatibility and required a selected profile plus the
  matching data-flow consent before an explicit cloud preference can be saved.
  `auto` remains consent-bound and local/local remains the reset/default.
- Wired profile deletion to clear matching profile references, restore affected
  legs to local, revoke the affected cloud consent, clear cached credentials,
  and notify future active-selection consumers.
- Added a Voice-tab setup surface showing active leg, locality, degraded reason,
  encryption availability, independent STT/TTS preference, independent cloud
  disclosures, profile selection, language, local reset, and redacted profile
  status. Profile secrets can be created or rotated but are immediately cleared
  from component state and never displayed.
- Added current local provider capability/status descriptors without warming
  models or changing the legacy runtime path.

### Verification

- Focused provider-service suite: 30 assertions pass for local defaults,
  consent/profile enforcement, redaction, validator isolation, rotation,
  deletion invalidation, fallback to local, and preload/IPC non-disclosure.
- TypeScript: main, preload, and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 26 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- Local provider adapters and live health checks begin in Phase 3. Until then,
  the setup UI labels current local capabilities as legacy/degraded instead of
  claiming an adapter contract check occurred.
- No cloud vendor adapter is installed yet, so profile testing reports that no
  installed validator is available. This avoids a fake network success or an
  unapproved outbound request.
- No profile activates a network leg in this checkpoint; provider selection and
  runtime fallback remain later gated phases.

## 2026-07-16 — Voice Agent Phase 1C: encrypted credential profiles

### Done

- Added a voice-provider credential store that reuses Foxy's injectable
  `Encryptor` contract without opening or depending on the calendar SQLite
  database.
- Persisted redacted profile metadata separately from OS-encrypted credential
  ciphertext. Renderer-safe metadata contains provider, supported legs, label,
  optional HTTPS endpoint/region, validation state, timestamps, and credential
  revision, but never the secret or ciphertext reference.
- Added create, metadata update, credential rotation, privileged credential
  resolution, validation, deletion, and explicit decrypted-cache invalidation.
  Rotation invalidates prior validation; deletion removes ciphertext, clears
  cache, and invokes a selection-invalidation callback.
- Refused all credential persistence when OS encryption is unavailable. Profile
  IDs and secret references are generated internally; identifiers, labels,
  provider legs, endpoints, regions, secret length, and metadata documents are
  validated with bounded schemas and path traversal protection.
- Used atomic temporary-file replacement for metadata and ciphertext writes.
  Validation failures expose only typed categories and never provider response
  bodies or submitted secret values.

### Verification

- Focused credential suite: 52 assertions pass for encrypted separation,
  unavailable encryption, redaction, persistence, rotation, validation,
  deletion, cache invalidation, traversal, malformed input, and secret-free
  errors.
- TypeScript: main, preload, and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 25 harnesses pass, including existing
  cancellation, fallback, permission, stale-output, and latency coverage.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- Dedicated privileged IPC, settings UI, profile-selection invalidation wiring,
  and provider-specific live credential tests are the next Phase 1 checkpoint;
  this commit keeps the storage/security primitive independently reviewable.
- No credential is read by a speech provider yet, and no cloud network request
  or provider activation was added. Local/local behavior remains unchanged.
- OS `safeStorage` availability is covered through the injectable contract; a
  packaged Windows DPAPI smoke still requires the packaged application host.

## 2026-07-16 — Voice Agent Phase 1B: provider settings migration and write validation

### Done

- Added the additive `voiceProviders` schema with independent STT/TTS
  preferences, local provider IDs, optional cloud profile references,
  per-leg cloud consent, explicit local/cloud fallback policy, preferred
  language, and provider-specific voice mappings.
- Defaulted new installs, old installs, and reset behavior to local Whisper and
  local Kokoro. Cloud microphone/audio consent, cloud assistant-text consent,
  and automatic cloud fallback remain off; installed local fallback remains
  on.
- Added a lenient disk migration that preserves valid provider choices while
  failing closed on malformed cloud consent. Existing `voiceTtsVoice` is mapped
  into the local Kokoro voice entry and remains available for compatibility.
- Kept legacy Kokoro voice writes synchronized with the new provider-specific
  voice map without deleting other providers' voice choices.
- Replaced the renderer's arbitrary generic settings write with a narrow
  main-process allowlist. Unknown keys, credential-like fields, invalid
  identifiers, path traversal, malformed locale tags, non-boolean consent,
  out-of-range speed values, and oversized voice maps are rejected without
  echoing submitted values in errors.
- Added reusable bounded region and HTTPS endpoint validation. Endpoints reject
  embedded credentials, query strings, and fragments so profile configuration
  cannot smuggle API keys into ordinary settings.
- Deep-cloned nested provider settings at the read boundary and added an
  explicit reset operation that revokes cloud consent and returns both legs to
  local providers.

### Verification

- Focused Phase 1B suites: 48 migration/default/reset assertions and 23
  renderer-write-policy assertions pass.
- TypeScript: main, preload, and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 24 harnesses pass, including existing positive,
  negative, cancellation, fallback, permission, stale-output, and latency-marker
  coverage.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- Encrypted credential profiles are the next Phase 1 checkpoint. No API key,
  authorization header, or decrypted secret is stored in or exposed through
  ordinary application settings.
- Dedicated redacted provider/credential IPC and provider settings UI remain
  deferred until the credential boundary exists, avoiding a partial cloud
  configuration surface.
- Provider selection, health-aware fallback circuits, and adapters for the
  current Whisper/Kokoro runtime belong to later phases. The new fallback values
  are policy configuration only and do not change runtime routing yet.
- No cloud provider, network request, or new audio path was added. Existing
  cancellation and latency behavior is regression-tested but unchanged by this
  settings-only stage.

## 2026-07-16 — Voice Agent Phase 1A: provider contracts and deterministic fakes

### Done

- Added provider-neutral capability, health, usage, request, transcript-event,
  speech-plan, audio-frame, and telemetry contracts for independent STT and TTS
  legs. Every provider operation carries `VoiceTurnContext` and accepts an
  `AbortSignal`.
- Added typed categories for configuration, authentication, unsupported
  capability, network/offline, rate limit/quota, timeout, provider/server,
  local model/resource, cancellation, protocol, and invalid-response failures.
- Added a provider stream guard that enforces strictly increasing sequences,
  exactly one terminal output, required finalization, generation/turn matching,
  deterministic cancellation, and source cleanup on abort or consumer return.
- Added content-free provider telemetry for outcome, latency, output counts,
  stale-output counts, normalized usage, and error category. Transcript text,
  speech-plan text, audio bytes, provider response bodies, and secrets are not
  included.
- Added deterministic fake streaming STT/TTS providers with injectable health,
  timing, scripts, typed failures, usage, stale contexts, sequence errors, and
  missing-final behavior.
- Added a reusable contract harness and STT/TTS suites covering positive flow,
  health, ordered streaming, exactly-once finalization, explicit abort,
  consumer cancellation, late output, terminal error events, thrown failures,
  protocol violations, invalid responses, and deterministic latency.

### Verification

- Focused provider suites: 29 STT assertions and 22 TTS assertions pass.
- TypeScript: main, preload, and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 22 harnesses pass.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.

### Not done, and why

- `voiceProviders` settings migration and strict main-process validation are the
  next Phase 1 checkpoint; separating them keeps this contract commit small and
  behavior-neutral.
- Encrypted credential profiles and dedicated redacted provider IPC are not in
  this checkpoint because they require a separately reviewed persistence and
  privilege boundary.
- Current Whisper and Kokoro implementations are not wrapped by these contracts
  yet. That is Phase 3 work after configuration and orchestration foundations.
- No cloud provider, selector, fallback circuit, network request, API key, or UI
  was added. Foxy's existing local voice runtime remains unchanged.

## 2026-07-16 — Voice Agent Phase 0: baseline, identity, and packaging safety

### Done

- Adopted `docs/voice-agent-orchestration.md` and
  `docs/voice-agent-implementation-plan.md` as the implementation contract.
- Added independent default-off gates for event orchestration, AudioWorklet
  capture, neural VAD, streaming/cloud STT, unified/cloud TTS, and natural
  barge-in. Existing settings are migrated without enabling new behavior.
- Added temporary `traceId`, `sessionId`, `turnId`, and `generation` context.
  Capture timing travels renderer → preload → main; speech context travels main
  → renderer with streamed and one-shot audio.
- Added privacy-safe latency markers for capture start, endpoint, IPC receipt,
  STT completion, LLM first delta, first speech chunk, first audible playback,
  and abort. The new metrics do not contain audio or transcript text.
- Made cancellation generation-aware. Late chunks from an older turn or
  generation are dropped, including after renderer queue cancellation; a
  cancelled one-shot Kokoro result cannot fall through to playback.
- Resolved the faster-whisper worker from `process.resourcesPath` in packaged
  builds and from the source tree in development. Missing worker, Python, and
  `faster-whisper` failures now include actionable guidance.
- Added the Whisper worker, Kokoro model, and ONNX native unpack rule to the
  active `package.json` builder configuration and mirrored the worker rule in
  `electron-builder.yml`.
- Added positive and negative coverage for flag normalization, turn identity,
  cancellation/stale output, latency propagation, worker resolution, missing
  dependencies, and active package resource configuration.

### Verification

- TypeScript: main, preload, and renderer configurations pass with `--noEmit`.
- Voice regression suite: all 20 harnesses pass, including existing streaming
  fallback, brain abort, endpoint, wake, routing, and permission flows.
- Production build: main, preload, notch, panel, and voice MCP bundles pass.
- Package smoke: unpacked Windows build contains
  `resources/voice/transcribe_server.py` (1,851 bytes) and the Kokoro ONNX model
  (325,532,232 bytes) under `resources/kokoro-model`.

### Not done, and why

- A controlled warm/cold waterfall with CPU and memory measurements over ten
  spoken turns was not recorded: this execution environment has no reference
  microphone/speaker setup or controlled network profile. The markers needed
  to collect that baseline are now present.
- A true clean-machine portable launch, local/local spoken turn, and manual ear
  test were not run: only the current Windows development host is available.
  The unpacked package/resource smoke passed, but it is not a substitute for a
  clean host with Python and `faster-whisper` installed.
- No provider abstraction, cloud traffic, new VAD, AudioWorklet capture, or
  dialogue-state behavior was enabled. Those belong to later gated phases; all
  Phase 0 flags remain off to preserve current behavior.

## Major Rewrite: Panel → Mascot-Only UI

### What Changed

The original Foxy had two windows (panel + notch) with terminal embed, session tabs, and checkpoint UI. All of that was removed in favor of a single floating mascot window.

**Removed:**
- Panel window (`panel-window.ts`, entire `src/renderer/` directory)
- Terminal manager, checkpoint manager, VS Code detector, session switcher
- 30+ dead IPC channels (terminal, panel, checkpoint, overlay, session-switcher)
- `vite.config.ts` (panel Vite config)
- Dead settings: soundsEnabled, vscodeIntegration, autoHideDelay, panelOpacity
- Dead types: CheckpointInfo, SessionSwitcherEntry

**Kept (all backend modules):**
- HTTP server, hook installer, permission manager, notification store
- Mascot engine, mascot store, asset cache, masko importer
- Settings manager, session store, tray, global shortcuts, preload

**Rewritten:**
- `notch-window.ts` → transparent draggable mascot window with position persistence
- `notch.tsx` → MascotApp + SpeechBubble React components
- `notch.css` → transparent body, mascot character, speech bubble styles
- `tray.ts` → enhanced right-click with activity feed, settings, mascot management
- `main.ts` → simplified startup, removed panel references

---

## Issues Fixed (in order)

### 1. MascotConfig.inputs Undefined Crash

**Symptom:** App crashed on startup when loading Stitch mascot.
**Root Cause:** Stitch JSON has no `inputs` field. `for (const input of config.inputs)` threw TypeError.
**Fix:** Added `if (config.inputs)` guards in `mascot-engine.ts` `loadConfig()` and `resetTriggers()`.

### 2. UUID Node IDs Don't Match Color/Emoji Lookups

**Symptom:** Mascot showed default color/emoji regardless of state.
**Root Cause:** `NODE_COLORS` map used simple IDs like "idle" but Stitch uses UUID node IDs.
**Fix:** Changed lookup to use `currentNodeName.toLowerCase()` instead of `currentNodeId`. Added "needs attention" (with space) to match Stitch's node name.

### 3. Vite Port Auto-Increment

**Symptom:** Mascot window showed blank white screen.
**Root Cause:** Port 5174 was in use by another process, Vite moved to 5175+ but Electron hardcoded `localhost:5174`.
**Fix:** Scan ports 5174-5180 in main.ts with retry logic.

### 4. Transparent Window Completely Invisible

**Symptom:** Window existed but nothing visible on screen.
**Root Cause:** `transparent: true` + CSS `background: transparent` + video `display: none` = fully invisible BrowserWindow.
**Fix:** (a) Video uses `opacity: 0/1` instead of `display: none/block`, (b) image `onError` fallback to emoji, (c) loading state with visible emoji.

### 5. AssistantResponse Invalid Hook Type

**Symptom:** All Claude Code hooks stopped firing entirely.
**Root Cause:** `AssistantResponse` is not a valid Claude Code hook type. Including it in settings.json caused Claude Code to reject the ENTIRE hooks section with error: "AssistantResponse: Invalid key in record. Files with errors are skipped entirely."
**Fix:** Removed `AssistantResponse` and `UserPromptSubmit` from hook registration. Only 14 valid types registered.

### 6. PowerShell Hooks Not Firing

**Symptom:** Claude Code hooks configured but Foxy received no events.
**Root Cause:** Claude Code runs hooks via bash shell even on Windows. PowerShell invocation from bash with complex quoting failed silently.
**Fix:** Replaced PowerShell (.ps1) script with bash+curl (.sh) script. Added `timeout` field to all hook entries (required by Claude Code).

### 7. PermissionRequest Auto-Allowing Immediately

**Symptom:** Permissions were approved without user interaction. No speech bubble appeared.
**Root Cause:** Race condition — Notification event (fired first) created a dummy permission entry with no HTTP resolver. When PermissionRequest arrived, it saw duplicate (same tool_use_id/canonical hash) and was skipped. The dummy entry had no resolver, so the HTTP connection timed out after 120s, and the script exited 0 (fail-open = auto-allow).
**Fix:** (a) Notification handler only sets alert animation, never creates permission entries. (b) Only PermissionRequest events create blocking permissions with HTTP resolvers.

### 8. Mascot Stuck in Needs Attention After Allow

**Symptom:** After clicking Allow, mascot stayed in "Needs Attention" state even though Claude Code was working.
**Root Cause:** After approval, `isAlert` was cleared but `isWorking` was still false (last state was alert). Edge condition for NeedsAttention → Working requires `isWorking==true AND isAlert==false` — both conditions needed to be true simultaneously.
**Fix:** When permission queue empties, main.ts sets `{ isWorking: true, isIdle: false, isAlert: false }`. This satisfies the transition conditions.

### 9. Overlay Size Not Resizing

**Symptom:** Changing overlay size in tray menu did nothing visually.
**Root Cause:** `setSize()` doesn't work on transparent BrowserWindows on Windows (Electron platform limitation).
**Fix:** Destroy and recreate the window with new dimensions. Position preserved. IPC handler registration guarded with flag to prevent duplicates on recreate.

### 10. Tray Checkbox Not Showing Selection State

**Symptom:** Auto-approve toggle in tray menu showed no visual indication of whether it was on or off.
**Root Cause:** Used unicode tick character prefix which was hard to distinguish from unchecked state.
**Fix:** Switched to Electron's native `type: "checkbox"` with `checked` property for proper platform-native checkbox rendering.

---

## Features Implemented

### Floating Draggable Mascot
- Transparent BrowserWindow with no frame, always on top
- Drag anywhere on screen via mousedown/mousemove IPC
- Position saved on move, restored on startup
- Off-screen position detection with fallback to default

### Hook-Driven State Machine
- 14 Claude Code hook types registered
- Bash script sender with blocking/fire-and-forget modes
- Mascot transitions: Idle ↔ Working ↔ Needs Attention ↔ Thinking
- 50ms tick interval for responsive state changes
- Immediate tick on system input changes (no polling delay)

### Permission Speech Bubble
- White card design with tool badge and command preview
- Allow / Deny buttons with direct Claude Code control
- "Always allow in this project" link
- Queue indicator ("N pending")
- Dismiss (Later) to defer permission to back of queue

### Auto-Approve Countdown
- Configurable in Settings (default: off)
- 10-second countdown displayed on Allow button
- Auto-approves when countdown reaches 0
- Timer cancelled on manual Allow/Deny/Dismiss
- Setting persisted across app restarts

### Mascot Import System
- Bundled Stitch mascot auto-imported on first run
- Clipboard import (JSON paste)
- File import (file dialog)
- Web import (Masko.ai POST /install)
- Background asset caching with immediate remote URL display

### System Tray
- Fox icon
- Aggregate status display
- Activity feed (last 10 notifications)
- Pending permissions with Allow/Deny
- Mascot selection and import
- Hook install/uninstall
- Settings: visibility, overlay size, sounds, auto-approve
