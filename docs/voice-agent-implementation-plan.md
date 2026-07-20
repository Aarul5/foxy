# Foxy Voice Agent Implementation Plan

**Status:** Phases 0–11 and cloud-LLM foundation implemented behind rollout gates; automated release gate passed; physical/live-provider validation pending<br>
**Date:** 2026-07-16<br>
**Source design:** [`voice-agent-orchestration.md`](voice-agent-orchestration.md)<br>
**Constraint:** This document and the source design are the implementation source of truth. Cloud transmission, structured writes, natural full duplex, and automatic provider selection remain independently gated until their acceptance criteria are met

> **2026-07-16 recovery note:** Gemini TTS circuit recovery now treats
> `listening` and `interrupted` as safe, content-free health-probe gaps. This
> prevents continuous hands-free mode from starving the idle-only recovery
> loop after a rate limit. Actual provider selection and fallback reasons are
> surfaced in diagnostics, and cloud-to-local fallback produces a throttled
> user notification. Quota bypass and immediate retry remain intentionally out
> of scope.

## 1. Outcome

The production voice orchestration design is now implemented without removing
Foxy's compatibility path. Delivery remains incremental at runtime: local
adapters and orchestration can be enabled independently, while cloud speech,
natural duplex, structured writes, and automatic selection require their own
policy and rollout gates.

The final system must support these independently selected speech configurations:

| STT | TTS | Expected use |
| --- | --- | --- |
| Local | Local | Default privacy-first/offline mode; current faster-whisper + Kokoro evolved behind adapters |
| Cloud | Local | Lower client STT compute or expanded language coverage while keeping assistant text/audio local |
| Local | Cloud | Local microphone privacy with a cloud voice selected for quality/style |
| Cloud | Cloud | Explicitly opted-in low-client-compute mode |

No phase may make cloud transmission an implicit consequence of enabling voice.

### 1.1 Current implementation snapshot

| Phase | Delivered state | Remaining release evidence |
| --- | --- | --- |
| 0 — Baseline/packaging | Turn/trace/generation IDs, latency spans, packaged Whisper resource path, feature flags | Physical clean-machine portable turn |
| 1 — Contracts/config/secrets | Normalized STT/TTS contracts, local-default migration, safeStorage credential profiles, dedicated validated IPC | Owner review of live cloud profiles/terms |
| 2 — Orchestration | Typed event bus, pure reducer, six authoritative states, cancellation tree, generation quarantine | Continue compatibility-facade cleanup after rollout |
| 3 — Local adapters | Registered local Whisper batch/streaming and Kokoro adapters with health/circuit state | Representative low-end hardware timings |
| 4 — Audio edge/VAD | Shared AudioWorklet, 20 ms bounded frames, local adaptive VAD, manual and hands-free capture ownership | Microphone/noise/device matrix |
| 5 — Streaming STT | Supervised framed Whisper, partial stability, 60 s turns, 90 s cold start, bounded batch fallback/retries | Physical long-form and slow-CPU validation |
| 6 — TTS/speaker | Unified segmented speech pipeline, normalized providers, bounded sequenced speaker, underrun telemetry | Physical ear/underrun matrix |
| 7 — Cloud STT | Opt-in OpenAI Realtime STT adapter, consent/credentials, cancellation and local fallback | Region, retention, quota, live credential acceptance |
| 8 — Cloud TTS | Opt-in OpenAI and Google Gemini 3.1 Flash TTS preview adapters, encrypted profiles, voice catalog/cache, SSE/PCM streaming, cancellation, and safe segment fallback | Gemini preview voice quality, quota/latency, region/terms, and live credential acceptance |
| 9 — Duplex/barge-in | Duplex governor, wake arbitration, echo self-trigger rollback; deterministic cancel-and-listen hotkey correction | Natural arbitrary interruption only on acoustically qualified devices |
| 10 — Structured tools | Registry/schema/policy, exact expiring one-use authorization, hook enforcement, idempotent router | Owner approval of enabled write-tool catalog |
| 11 — Selection/rollout | Provider scoring, per-leg circuits/fallback budgets, diagnostics, content-free audit, automatic gate rollback | Canary cohorts and two stable release cycles |

The implementation has 86 deterministic voice harnesses. Main, preload,
notch, usage-panel, and voice-MCP production builds pass. Source defaults for
all orchestration gates remain false; the local release-candidate test profile
enables event orchestration, AudioWorklet capture, neural VAD, streaming STT,
unified speaker, and natural barge-in while leaving both cloud gates,
`structuredTools`, and `autoProviderSelection` false.

### 1.2 Conversation remediation checkpoints

The post-implementation physical test findings were addressed as separate,
reversible commits:

| Stage | Commit | Result |
| --- | --- | --- |
| Behavior audit | `da1cc64` | Durable content-free capture, endpoint, state, provider, cancellation, latency, and duplex evidence |
| Long turns | `60afb10` | Manual capture submits only on the second hotkey; hands-free waits through 3–4 second pauses; 60 second bounds |
| VAD/STT readiness | `ee1f22e` | Production local VAD, long-turn streaming limits, supervised cold/warm recovery, batch fallback |
| Correction ownership | `ba21cff` | Hotkey during thinking/speaking cancels stale work and immediately records the replacement correction |
| Response latency | `c5c12c8` | Local clock/date/day intents and a reusable read-only Haiku stream process; write/Sonnet lanes stay one-shot |

The full done/not-done/why record for each checkpoint is in
[`CHANGELOG.md`](CHANGELOG.md).

## 2. Current code baseline

The plan assumes the current `foxy-connector` branch and its existing behavior.

### 2.1 Shipped seams to preserve

| Current file/module | Existing responsibility | Migration role |
| --- | --- | --- |
| `src/notch-renderer/voice/recorder.ts` | Legacy `ScriptProcessorNode` compatibility capture | Keep only as the flag-off fallback; `audio-edge.ts` owns the shared AudioWorklet path when enabled |
| `src/notch-renderer/voice/endpoint.ts` | Pure RMS endpoint detector | Retain as deterministic fallback/signal inside adaptive endpoint policy |
| `src/notch-renderer/voice/wake-gate.ts` | Pure RMS wake-window gate | Retain as local pre-cloud privacy gate |
| `src/notch-renderer/voice/wake-listener.ts` | Wake capture and state-tagged playback listening | Move onto the shared audio edge without changing wake semantics first |
| `src/notch-renderer/voice/controller.ts` | Renderer states, toggle, endpoint action, playback cancellation | Reduce to UI/device adapter after main orchestration becomes authoritative |
| `src/notch-renderer/voice/chunk-queue.ts` | Turn ordering, stale chunk rejection, completion | Wrap as first `Speaker` implementation; add generation and buffer telemetry |
| `src/notch-renderer/voice/tts.ts` | System TTS fallback and WAV chunk playback | Split fallback synthesis from speaker playback over time |
| `src/main/agent/voice/whisper/native-whisper.ts` | Persistent Python worker, batch temp-file transcription | First local STT adapter; later evolve transport to streaming frames/events |
| `src/main/agent/voice/local-kokoro.ts` | Local batch/stream Kokoro synthesis and WAV encoding | First local TTS adapter |
| `src/main/agent/voice/speech-pipeline.ts` | Head gating, smart acknowledgement, sentence-stream synthesis, final marker | Preserve behavior behind response segmenter + TTS provider contract |
| `src/main/agent/voice/brain.ts` | Claude CLI batch/stream transport and process abort | First LLM provider adapter/fallback |
| `src/main/agent/voice/voice-session.ts` | Intent routing, day session, confirmation, conversation, barge-in | Compatibility facade while `ConversationManager` is introduced |
| `src/main/interaction/broker.ts` | Cross-modality present/ask/confirm | Keep; delegate tool authority to hardened permission engine |
| `src/main/agent/secrets/*` | `safeStorage` encryption and ciphertext-reference storage | Reuse/extract for speech-provider credential profiles |
| `src/main/main.ts` | Current voice composition root and IPC wiring | Shrink gradually into construction/wiring only |

### 2.2 Existing settings and IPC

Settings retain `voiceEnabled`, `voiceHotkey`, `voiceTtsVoice`,
`voiceTtsSpeed`, and `voiceWakeEnabled`, and now add provider policy,
credential-profile references, and independent orchestration flags. The enabled
audio path streams validated bounded frames while retaining one bounded final
PCM buffer for batch fallback compatibility; synthesized output is sequenced
and generation-labelled.

The compatibility/migration invariants are:

- preserve those keys and their defaults;
- treat `voiceTtsVoice` as the selected local Kokoro voice until migrated;
- provider policy remains optional and migrates to local defaults;
- never store API keys through generic `SETTINGS_SET`;
- versioned IPC/audio frame schemas make old renderer/main combinations fail clearly during development.

### 2.3 Current test baseline

The current 80-harness voice suite covers state properties, abort/generation
quarantine, chunk/frame bounds, manual and adaptive endpointing, wake routing,
local/cloud provider contracts, secrets/privacy, circuits/fallback, structured
permissions, persistent model reuse, failure injection, rollout, soak, and
production wiring. Live Claude and physical acoustic checks remain explicit
manual gates.

Every implementation phase must keep the existing harness green and add focused contract/state/provider tests. Rewriting existing tests wholesale is not acceptable because they protect shipped behavior.

### 2.4 Packaging status

The portable build copies `transcribe_server.py` into packaged resources and
runtime resolves packaged/development paths separately. A physical clean-machine
portable voice turn remains required before general availability.

## 3. Delivery principles

1. **Behavior-preserving seams first.** Wrap the existing implementation before replacing it.
2. **One authority.** Only the main-process `ConversationManager` changes dialogue state or turn generation.
3. **Local default forever.** Migrations and resets resolve to local STT/TTS unless the user explicitly selected otherwise.
4. **Cloud consent per leg.** Microphone audio consent and assistant-text consent are independent.
5. **No secret in settings.** Provider profiles contain opaque secret references only.
6. **Cancellation before cleanup.** Increment generation and mute locally before awaiting provider aborts.
7. **Fail closed for side effects and cloud expansion.** A fallback may not widen permission or privacy scope.
8. **Small reversible changes.** Every phase has a feature flag, fallback, and exit test.
9. **No big-bang `main.ts` rewrite.** Move composition into modules incrementally.
10. **Measure before optimizing.** Baseline and per-stage telemetry precede provider scoring.

## 4. Dependency plan

```mermaid
flowchart TD
    P0["Phase 0<br/>Baseline, trace IDs, packaging smoke"] --> P1["Phase 1<br/>Contracts, settings, credential profiles"]
    P1 --> P2["Phase 2<br/>Event bus, reducer, cancellation generations"]
    P2 --> P3["Phase 3<br/>Provider adapters around current local stack"]
    P3 --> P4["Phase 4<br/>AudioWorklet, bounded frames, adaptive VAD"]
    P4 --> P5["Phase 5<br/>Streaming local STT"]
    P3 --> P6["Phase 6<br/>Unified TTS and speaker path"]
    P5 --> P7["Phase 7<br/>Opt-in cloud STT"]
    P6 --> P8["Phase 8<br/>Opt-in cloud TTS"]
    P4 --> P9["Phase 9<br/>Measured duplex and natural barge-in"]
    P5 --> P9
    P6 --> P9
    P2 --> P10["Phase 10<br/>Structured tool policy and permissions"]
    P7 --> P11["Phase 11<br/>Hybrid selection, fallback, canary"]
    P8 --> P11
    P9 --> P11
    P10 --> P11
```

Phase numbers are dependency order, not release dates. Local-only improvements can ship before cloud work is enabled.

## 5. Planned code organization

The target tree extends the source-design layout with provider selection and credentials:

```text
src/main/agent/voice/
  orchestration/
    conversation-manager.ts
    reducer.ts
    state.ts
    events.ts
    event-bus.ts
    turn-cancellation.ts
    effects.ts
  providers/
    types.ts
    registry.ts
    selector.ts
    health.ts
    circuit-breaker.ts
  stt/
    provider.ts
    local-whisper-batch.ts
    local-whisper-stream.ts
    cloud/<approved-provider>.ts
  tts/
    provider.ts
    local-kokoro.ts
    local-system.ts
    cloud/<approved-provider>.ts
    response-segmenter.ts
  credentials/
    profile-types.ts
    provider-credential-store.ts
  telemetry/
    trace.ts
    metrics.ts
    redaction.ts

src/notch-renderer/voice/
  audio-worklet/
    capture-processor.ts
    playback-processor.ts
  capture.ts
  endpoint-policy.ts
  duplex-governor.ts
  speaker.ts
```

Provider-specific modules are named only after a provider is approved. Do not create a “generic cloud” module containing vendor conditionals.

## 6. Phase 0 — Baseline, identifiers, and packaging safety

### Objective

Make current behavior measurable and deployable without changing the voice experience.

### Tasks

#### P0.1 Capture baseline behavior

- Record warm/cold timings for microphone start, endpoint, Whisper completion, Claude first delta, Kokoro first WAV, first audible audio, and abort.
- Record current memory/CPU during idle wake listening and ten sequential turns.
- Document reference device, microphone, speaker/headset, and network conditions.
- Store metrics only; do not retain audio/transcript content.

#### P0.2 Introduce trace/turn identifiers at existing seams

- Define a temporary `VoiceTurnContext` with `traceId`, `sessionId`, `turnId`, and `generation`.
- Thread identifiers through existing main logs, speech chunks, and renderer completion callbacks.
- Preserve current `turnId` ordering semantics in `ChunkQueue`.
- Add tests that stale identifiers cannot revive cancelled playback.

#### P0.3 Add clean-machine packaging smoke

- Copy the Python transcription worker into packaged resources.
- Resolve the worker path from `process.resourcesPath` in packaged mode and source path in development.
- Validate Python/faster-whisper availability with an actionable error.
- Verify Kokoro ONNX/native unpacking and the bundled model.
- Launch the portable artifact on a clean Windows environment and complete one local/local voice turn.

#### P0.4 Establish feature flags and kill switches

Plan independent flags for event orchestration, audio worklet, neural VAD, streaming STT, cloud STT, unified speaker, cloud TTS, and natural barge-in. Defaults preserve current behavior.

### Tests

- Existing 82 voice harnesses.
- New identifier propagation/stale-output tests.
- Packaged-resource path unit tests.
- Manual clean-machine portable smoke.

### Exit criteria

- Reproducible baseline waterfall exists.
- Portable local voice works without the source tree.
- No user-visible behavior change.
- Every later feature has a kill switch.

## 7. Phase 1 — Provider contracts, configuration, and credentials

### Objective

Create stable speech-provider seams and privacy-safe configuration without changing the selected runtime providers.

### Tasks

#### P1.1 Define normalized provider types

Add provider-neutral STT/TTS capabilities, request/event/frame types, health states, usage, and typed error categories. All operations accept `AbortSignal` and turn context.

Error categories should include:

- configuration/authentication;
- unsupported capability;
- network/offline;
- rate limit/quota;
- timeout;
- provider/server;
- local model/resource;
- cancelled;
- protocol/invalid response.

#### P1.2 Add settings schema and migration

- Add optional `voiceProviders` settings matching the source design.
- Backfill local/local preferences when absent.
- Map existing `voiceTtsVoice` into the local Kokoro voice selection without deleting the old field during compatibility phases.
- Validate all identifiers, locale tags, endpoints/regions, and booleans on main-process write.
- Ensure “reset voice settings” returns to local/local and disables cloud consent.

#### P1.3 Build credential profile storage

- Extract or reuse the existing `SafeStorageEncryptor` pattern without coupling voice startup to the calendar SQLite database.
- Persist profile metadata separately from encrypted secret bytes.
- Return redacted profile status only.
- Refuse plaintext persistence when OS encryption is unavailable.
- Support create/update/delete/validate/rotate operations.
- Ensure deleting a profile cancels new cloud selection and invalidates cached credentials.

#### P1.4 Add dedicated IPC and settings UI plan

The product exposes dedicated validated handlers for:

- list provider capabilities/health;
- list redacted profiles;
- create/update/delete/test a profile;
- update STT/TTS preference and cloud data consent;
- select per-provider voice/language;
- show active provider and degraded/fallback status.

The generic settings IPC never accepts or returns credentials.

#### P1.5 Implement provider contract harness

Create reusable suites that assert streaming order, finalization exactly once, abort behavior, late-event handling, health reporting, typed errors, and content-free telemetry. Fake providers must support deterministic timing and failure injection.

### Tests

- Settings migration from current defaults and existing user values.
- Credential encryption, unavailable encryption, redaction, rotation, deletion, and path traversal rejection.
- IPC validation and renderer non-disclosure.
- Contract suite against fake STT/TTS providers.

### Exit criteria

- Local/local remains selected after migration.
- No secret appears in settings JSON, SQLite, logs, renderer payloads, or snapshots.
- Provider contracts and fake adapters are stable enough for orchestration work.

## 8. Phase 2 — Event bus, state reducer, and cancellation generations

### Objective

Make the main process the single authority for the six dialogue states and all asynchronous turn effects.

### Tasks

#### P2.1 Define typed events and bounded bus

- Implement the `VoiceEvent` envelope from the source design.
- Define critical versus lossy diagnostic events.
- Serialize reducer processing per session.
- Use bounded subscriber queues and record dropped diagnostic-event counts.
- Keep PCM off the generic event bus; pass bounded buffer references/frames.

#### P2.2 Implement the pure reducer

Support exactly:

- `idle`;
- `listening`;
- `thinking`;
- `executing_tool`;
- `speaking`;
- `interrupted`.

Reject invalid transitions and return explicit effects instead of performing I/O inside the reducer.

#### P2.3 Implement cancellation tree

- One root `AbortController` per generation.
- Child scopes for STT, model, each tool call, TTS, and playback.
- Increment generation before invoking abort callbacks.
- Require turn/generation on every provider event.
- Quarantine non-cancellable tool outcomes from replaced turns.

#### P2.4 Introduce `ConversationManager` behind compatibility facade

- Route current `VoiceSession` operations through the manager when the feature flag is enabled.
- Preserve current intent precedence, same-day session restoration, follow-up mic, spoken alert options, and batch fallback.
- Keep `VoiceSession` as the `InteractionChannel` facade until downstream callers no longer depend on it.

#### P2.5 Make renderer state derived

- Map authoritative main states to the current renderer `recording/thinking/speaking/idle` vocabulary during compatibility.
- Stop allowing renderer callbacks to create an impossible main state.
- Rehydrate current state after transparent-window recreation.

### Tests

- Table-driven transition tests.
- Property tests over randomized event sequences and timer races.
- Late generation from STT, LLM, tool, TTS, and speaker.
- Stop during thinking/speaking/tool execution.
- Window recreation and state rehydration.
- Current conversation/session harness behavior through the facade.

### Exit criteria

- One reducer owns state.
- Invalid-transition count is zero in current live smoke.
- Late output cannot play after cancellation.
- Disabling the flag returns to current orchestration.

## 9. Phase 3 — Wrap current local providers

### Objective

Run today's faster-whisper and Kokoro behavior through the new provider interfaces before changing their internals.

### Tasks

#### P3.1 Local batch STT adapter

- Wrap `NativeWhisper.transcribe()` as a batch-capable STT provider.
- Emit a normalized final event and typed usage/timing.
- Propagate cancellation locally even if the current Python request cannot be preempted; generation-drop its result.
- Move warm-up and disposal into provider lifecycle.

#### P3.2 Local Kokoro adapter

- Wrap `createSpeechStream()` and `synthesizeLocal()` behind `StreamingTts`.
- Preserve current voice/speed, tone delta, sentence splitting, and smart acknowledgements.
- Emit normalized audio frames rather than exposing Kokoro result shapes.

#### P3.3 System TTS degraded adapter

- Isolate browser/Windows speech synthesis as a fallback provider, separate from WAV playback.
- Mark its capabilities honestly: limited frame observability and cancellation acknowledgment.
- Keep it ineligible for full-duplex automatic selection until contract tests pass.

#### P3.4 Provider registry and health

- Register adapters by stable ID.
- Report model installed/loading/warm/failed.
- Add startup health without forcing expensive model load when voice is disabled.
- Add supervised worker restart and circuit state.

### Tests

- Shared provider contract suites against real local adapters where practical.
- Warm-up idempotency and worker crash.
- Kokoro frame order and abort.
- Current audio output golden/smoke comparison.

### Exit criteria

- Local/local user experience matches baseline.
- Current direct construction in `main.ts` is replaced by registry lookup under the feature flag.
- Provider failures are typed and observable.

## 10. Phase 4 — Real-time renderer audio edge

### Objective

Replace full-turn IPC buffers and deprecated capture callbacks with bounded, timestamped streaming frames while preserving endpoint behavior.

### Tasks

#### P4.1 Build capture `AudioWorklet`

- Produce 20 ms logical frames with monotonic timestamps.
- Use transferable buffers or a shared ring with explicit read/write indices.
- Preserve mono 16 kHz normalization for current Whisper.
- Add clipping, dropped-frame, permission, and device-change events.

#### P4.2 Add capture facade and compatibility adapter

- Keep the current `Recorder` API available behind a flag.
- Allow old batch STT to accumulate bounded frames for one turn without using old `ScriptProcessorNode` when the new edge is enabled.
- Enforce maximum duration and memory budget.

#### P4.3 Introduce adaptive endpoint policy

- Feed current RMS detector as one signal.
- Add adaptive noise floor and optional neural VAD.
- Combine VAD, STT stability (when available), mode, and incomplete-phrase margin.
- Keep fixed current endpoint settings as kill-switch fallback.

#### P4.4 Unify wake and foreground capture

- Reuse one audio edge where possible to avoid competing microphone streams.
- Preserve local wake gating before any cloud upload.
- Preserve playback state tags used by command barge-in.

### Tests

- Worklet frame/timestamp and ring wraparound.
- Backpressure/drop policy.
- Device removal and permission revocation.
- Existing endpoint/wake tests plus acoustic fixtures.
- First-phoneme/pre-roll comparison.

### Exit criteria

- No unbounded utterance buffer or full PCM copy is required for streaming providers.
- Batch local fallback still works.
- Endpoint/wake regression stays within approved bounds.

## 11. Phase 5 — Streaming local STT

### Objective

Deliver local partial/stable/final transcripts without temporary-file round trips.

### Tasks

#### P5.1 Select incremental local engine/transport

Benchmark framed faster-whisper, a Whisper-compatible native stream, or an approved ONNX/native alternative against required hardware. Decide based on latency, WER proxy, CPU/RAM, packaging, cancellation, and license.

#### P5.2 Implement framed worker protocol

Protocol messages include initialize, start turn, audio frame, endpoint, cancel, result, health, and shutdown. All messages include turn/generation and bounded length.

#### P5.3 Normalize transcript stability

- Convert provider revisions into partial/stable/final.
- Ensure stable prefixes never shrink without an explicit revision event.
- Emit word timing/confidence when available.
- Accept only one final.

#### P5.4 Preserve batch fallback

- Keep `local-whisper-batch` available behind selector/circuit breaker.
- Replay only bounded current-turn in-memory PCM after streaming failure.
- Never persist fallback audio to diagnostic storage by default.

### Tests

- Streaming protocol fragmentation, malformed frames, worker restart, and cancellation.
- Partial churn and final exactly once.
- Audio replay boundary and duplicate-final rejection.
- Corpus latency/accuracy comparison against current batch worker.
- Packaged worker/model smoke.

### Exit criteria

- Local first partial/final targets are met on supported hardware.
- Batch fallback succeeds without duplicate conversation turns.
- Temporary PCM files are no longer used by the primary local path.

## 12. Phase 6 — Unified TTS and speaker pipeline

### Objective

Separate text segmentation, synthesis providers, and audible playback so local/cloud TTS share one cancellation and backpressure path.

### Tasks

#### P6.1 Extract response segmenter

- Move speakable filtering, `[tone:]` handling, confirmation gating, sentence/clause release, and smart-ack decision into provider-neutral code.
- Preserve the current rule that hidden thinking and nested tool output are never spoken.

#### P6.2 Implement normalized audio frames

Add segment ID, turn/generation, sequence, format, sample rate, duration, and final marker. Decode compressed provider output in a worker before speaker enqueue.

#### P6.3 Build bounded speaker

- Replace ad hoc `Audio` element creation with scheduled Web Audio/`AudioWorklet` playback.
- Add adaptive low/high watermarks, underrun metrics, crossfade, render reference, and deterministic flush acknowledgment.
- Preserve current stale-turn drop logic from `ChunkQueue`.

#### P6.4 Adapt smart acknowledgements

Keep pre-generated local acknowledgements. Play them only when predicted meaningful first audio is slower than the acknowledgement cost and no real segment is queued.

### Tests

- Segment release/gating and punctuation fuzz.
- Audio ordering, decode, buffer watermarks, underrun, and crossfade.
- Abort before/after first audible frame.
- Duplicate segment suppression.
- Existing speech pipeline/chunk queue harnesses through adapters.

### Exit criteria

- Kokoro uses the unified path with baseline-equivalent output.
- Speaker reports first audible/completion/flush precisely.
- Old generation is inaudible after flush.

## 13. Phase 7 — Opt-in cloud STT

### Objective

Add one approved cloud streaming STT provider without weakening local defaults or wake privacy.

### Preconditions

- OpenAI Realtime (`gpt-realtime-whisper`) selected through the architecture
  decision in §6.12 of the orchestration design.
- Data retention, account terms, regions, pricing/quota, streaming protocol, cancellation, and supported languages reviewed.
- Credential profile and cloud-microphone consent UI approved.

### Tasks

#### P7.1 Implement provider adapter

- Authenticate only in main/worker context.
- Establish and supervise streaming connection.
- Encode/resample frames as required.
- Normalize partial/stable/final, usage, rate limits, and errors.
- Stop network send immediately on cancel and discard late frames.

#### P7.2 Enforce local privacy gate

- Push-to-talk uploads only after the user starts a turn.
- Wake mode uploads only after local wake acceptance.
- No ambient rolling buffer is transmitted.
- Settings/cloud indicator reflects active remote audio.

#### P7.3 Add selector/circuit behavior

- Explicit cloud preference selects only a healthy authenticated profile.
- `auto` requires cloud consent and capability match.
- Invalid auth opens circuit; offline/rate limit follows typed retry policy.
- Local fallback replays only current bounded PCM when allowed.

#### P7.4 Add shadow evaluation mode

Internal-only, explicit-consent mode may run cloud STT in parallel with local STT for labeled quality comparison. Only one result controls conversation; content is not logged, and shadow mode is never default.

### Tests

- Fake server protocol, fragmentation, disconnect, rate limit, invalid auth, timeout, and cancel.
- No network before local wake acceptance.
- Consent/policy denial and enterprise override.
- Fallback replay and one-final invariant.
- Opt-in live provider test excluded from default offline CI.

### Exit criteria

- Cloud STT meets contract/cancellation/privacy tests.
- Cloud audio is impossible without matching consent.
- Local STT remains fully functional with cloud disabled or offline.

## 14. Phase 8 — Opt-in cloud TTS

### Objective

Add approved cloud streaming TTS providers through the unified TTS/speaker path
without introducing provider-specific branches into conversation orchestration.

### Preconditions

- OpenAI Speech (`gpt-4o-mini-tts`, streamed PCM) remains supported through the
  existing adapter.
- Google Gemini (`gemini-3.1-flash-tts-preview`, streamed SSE carrying 24 kHz
  PCM) is the newly approved profile option. Preview stability, deployment
  retention, pricing/quota, voice rights, and commercial terms remain cohort
  rollout gates.
- Cloud-assistant-text disclosure and voice selection UX approved.

### Tasks

#### P8.1 Implement provider adapter

- Send only one sanitized speakable segment plus voice/prosody metadata.
- Stream frames/chunks into normalized decoder/output.
- Emit usage/cost and typed provider errors.
- Abort network and decoding on cancellation.

#### P8.2 Implement safe segment fallback

- If failure occurs before first audible acknowledgment, synthesize whole segment locally when allowed.
- If some audio was audible, resume only at a later unsaid segment or show visual response.
- Use segment playback acknowledgment to prevent repeated speech.

#### P8.3 Add voice catalog/cache

- Cache non-secret voice metadata with TTL and configuration revision.
- Validate saved voice still exists; otherwise select a declared provider default and notify user.
- Do not fetch voice catalog when cloud TTS is disabled unless the user opens provider setup.

### Tests

- Streaming/decoder fragmentation and unsupported encoding.
- Cancellation and late-frame rejection.
- Before/after-audible fallback boundaries.
- No hidden/tool content in cloud payload.
- Consent and profile deletion during a turn.

### Exit criteria

- Cloud TTS can be independently enabled with local STT.
- No duplicate audible segment during fault injection.
- Local Kokoro remains default and fallback.

### Phase 8 provider extension record — Google Gemini TTS (2026-07-16)

#### Done

- Added the isolated `gemini-streaming-tts` adapter using
  `gemini-3.1-flash-tts-preview`, `streamGenerateContent?alt=sse`, the
  `x-goog-api-key` header, the documented prebuilt voice catalog, and normalized
  mono 24 kHz PCM output.
- Added exact-model credential validation for encrypted `google-gemini`
  profiles. API keys remain main-process-only, never enter URLs or generic
  settings, and are absent from telemetry and public profile responses.
- Bound each cloud runtime candidate to its matching credential-provider ID so
  selecting a Gemini profile cannot activate OpenAI TTS, and selecting an
  OpenAI profile cannot activate Gemini TTS.
- Generalized catalog/default-voice resolution, active remote indicators,
  policy-revocation cancellation, startup health, circuits, and safe local
  fallback across both cloud TTS providers.
- Added a Settings preset, model-safe profile test, explicit cloud-runtime
  toggle, selected-provider voice list, and the existing independent
  assistant-text consent and TTS preference controls.
- Added positive streaming/fragmentation tests plus negative consent,
  authentication, invalid format/sample rate, cancellation, credential
  validation, privacy, provider-binding, and rollout-wiring coverage.

#### Not done, and why

- No owner API key was stored by development tooling or used in automated
  tests. A live synthesis would transmit assistant text and consume external
  quota, so it remains an explicit owner-run acceptance test.
- Gemini 3.1 Flash TTS is a preview model. Physical voice quality, first-audio
  latency, rate-limit/quota behavior, service-side policy/retention acceptance,
  and sustained provider availability require live rollout evidence.
- The adapter does not replay a segment after audible cloud output. This is an
  intentional duplicate-speech safety boundary, not a missing retry path.

### Phase 8 expressive performance extension (2026-07-16)

#### Done

- Converted Google's TTS prompting guide into a runtime Claude performance
  rule rather than an unused repository-only skill. Eligibility is recomputed
  per turn from feature flags, consent, provider preference, and the validated
  `google-gemini` profile.
- Added a curated two-tag budget, subtle-use/default-none guidance, sensitive
  context exclusions, confirmation protection, and deterministic stripping for
  local/OpenAI/text/fallback paths.
- Rebuilt the Gemini request prompt around Audio Profile, Scene, Director's
  Notes, Sample Context, and an explicitly delimited Transcript. Tone controls
  now provide descriptive performance direction instead of a single adjective.
- Added all 30 documented voice traits to capabilities and the Settings voice
  selector.
- Added exactly one abortable retry for preview-model HTTP 5xx responses before
  any audio is accepted; rate limits and post-audio failures are not retried.
- Added a durable operator-facing rule document and deterministic tests for
  Claude rule activation, tag vocabulary/budget, safety stripping, prompt
  structure, voice traits, retry, cancellation compatibility, and fallback
  transcript cleanliness.

#### Not done, and why

- Foxy does not dynamically change the selected voice to match each emotion.
  Voice identity remains a stable user choice; director guidance and restrained
  tags shape delivery without surprising voice switches.
- Multi-speaker TTS is not enabled for assistant conversation because Foxy has
  one speaking identity and the normalized speaker contract is single-channel.
- Acoustic naturalness, whether individual tags are interpreted rather than
  spoken, and voice/prompt pair quality still require physical listening across
  representative replies. Automated tests can verify the prompt and audio
  contract, not subjective performance.

## 15. Phase 9 — Measured duplex and natural barge-in

### Objective

Move from conservative command interruption to natural full-duplex only where acoustic measurements make it safe.

### Tasks

#### P9.1 Add render reference and acoustic metrics

- Feed speaker timestamps/energy to the duplex governor.
- Measure correlation, residual echo, clipping, ERLE proxy, and headset status.
- Expose `full`, `command`, and `half` modes.

#### P9.2 Implement duck-then-accept

- Duck on probable independent near-end speech.
- Accept arbitrary interruption only in `full` mode.
- Keep exact stop/wake commands in `command` mode.
- Demote immediately on echo self-trigger or weak cancellation.

#### P9.3 Bind interruption to generation cancellation

- Flush speaker first.
- Increment generation and abort STT/LLM/tool/TTS in parallel.
- Continue replacement capture locally regardless of cloud provider shutdown latency.
- Quarantine non-cancellable old tool results.

### Tests

- Acoustic echo/playback corpus and double-talk.
- Time-to-duck/mute and provider abort latency.
- Self-trigger/false stop regression.
- Cloud STT/TTS late frames after barge-in.
- Device/headset changes and duplex demotion.

### Exit criteria

- Command mode is at least as reliable as current behavior.
- Full mode is enabled only for qualified sessions/cohorts.
- Old-generation content never becomes audible after accepted barge-in.

## 16. Phase 10 — Structured tool policy and permissions

### Objective

Remove textual `[CONFIRM]` as the authority mechanism while preserving its user experience during migration.

### Tasks

#### P10.1 Build tool registry and schemas

Register Foxy/MCP tools with version, JSON schema, connector, risk, sensitivity, idempotency, timeout, cancellation, redaction, and preview builder.

#### P10.2 Build policy evaluator

- Evaluate local/external/sensitive read, reversible write, destructive, and prohibited classes.
- Enforce enterprise/user policy outside the model.
- Unknown or changed calls fail closed.

#### P10.3 Implement bound authorization

- Hash normalized arguments and human preview.
- Bind permission to principal/session/turn/tool/version/expiry/single-use nonce.
- Resolve spoken “yes” only against the active request.
- Invalidate on interruption, mutation, timeout, decline, session/profile change, or replay.

#### P10.4 Compatibility with current brain

- Parse current `[CONFIRM]` only as a proposal display during transition.
- Do not grant writes by simply omitting disallowed tools after an unbound yes.
- Move actual tool execution behind authorized router calls.

### Tests

- Mutation, replay, wrong turn/session, expiry, concurrent prompts, and double yes.
- Tool result after interruption.
- Idempotent write retry and unknown outcome reconciliation.
- Prompt/tool-output injection attempts.

### Exit criteria

- The model cannot authorize itself.
- All writes have an auditable bound authorization.
- Fault injection produces zero duplicate/unauthorized writes.

## 17. Phase 11 — Hybrid selection, observability, and rollout

### Objective

Enable production provider selection/fallback and staged release based on measured safety and quality.

### Tasks

#### P11.1 Implement selector scoring

Order hard privacy/policy, explicit preference, capabilities, health/auth/quota, device load, recent latency/error, and cost. Pin the result for one turn.

#### P11.2 Implement circuit breakers and safe fallback

- Separate circuit per provider/profile/leg.
- Half-open probes occur outside active turns.
- Local fallback cannot widen privacy.
- Cloud fallback remains disabled unless explicitly consented.
- Prevent fallback loops with attempt budget and visited-provider set.

#### P11.3 Complete observability

- Turn waterfall spans and state transitions.
- Provider selection/fallback/circuit/cancellation metrics.
- Cloud bytes/duration/usage/cost without content.
- AEC/duplex, VAD, STT, TTS, speaker, tool, and permission dashboards.
- Redaction tests and diagnostic-mode controls.

#### P11.4 Build diagnostics UI

Show active STT/TTS provider, locality, health, warm/cold, last latency, fallback reason, duplex mode, audio device settings, credential/profile status, and last-turn waterfall. Do not display secrets or sensitive content.

#### P11.5 Canary and rollback

Rollout order:

1. Local providers behind new contracts.
2. New reducer/event bus.
3. AudioWorklet and streaming local STT.
4. Unified local TTS/speaker.
5. Cloud STT opt-in cohort.
6. Cloud TTS opt-in cohort.
7. Natural barge-in qualified-device cohort.
8. `auto` provider selection.

Auto-disable affected flags on state violations, credential/privacy anomalies, repeated post-cancel output, provider crash loops, echo self-trigger, or SLO regression.

### Tests

- Selector matrix/property tests.
- Fallback loops and circuit transitions.
- Offline/online, CPU pressure, quota, credential rotation, and enterprise-policy changes.
- Eight-hour soak and repeated provider switching at turn boundaries.
- Clean-machine portable matrix: local/local mandatory; cloud legs with injected secure test credentials.

### Exit criteria

- Two stable release cycles in local-only mode.
- Cloud cohorts meet privacy, cancellation, latency, reliability, and cost gates.
- Rollback does not corrupt settings, credentials, or conversation history.
- The current local push-to-talk path remains available as emergency fallback.

## 18. Test inventory

The lightweight voice harness pattern is implemented and remains the required
regression boundary. The list below is a logical inventory; current filenames
may be more specific (for example, separate wiring and provider-runtime tests).

```text
tests/voice/
  event-bus.test.cjs
  state-reducer.test.cjs
  turn-cancellation.test.cjs
  conversation-manager.test.cjs
  provider-contract-stt.test.cjs
  provider-contract-tts.test.cjs
  provider-selector.test.cjs
  provider-circuit-breaker.test.cjs
  provider-settings-migration.test.cjs
  provider-credential-store.test.cjs
  local-whisper-adapter.test.cjs
  local-whisper-stream.test.cjs
  local-kokoro-adapter.test.cjs
  audio-frame-ring.test.cjs
  endpoint-policy.test.cjs
  speaker-buffer.test.cjs
  hybrid-stt-fallback.test.cjs
  hybrid-tts-fallback.test.cjs
  cloud-consent.test.cjs
  permission-binding.test.cjs
  voice-redaction.test.cjs
  packaged-voice-smoke.cjs
  llm-provider-settings.test.cjs
  nvidia-model-router.test.cjs
  nvidia-chat-adapter.test.cjs
  hybrid-voice-brain.test.cjs
```

Live provider tests are opt-in and skipped without secure CI credentials. Unit/contract tests use fake servers and never require network access.

## 19. Review and change sequence

Keep future changes reviewable and independently reversible. The table records
the original delivery boundaries; completed code remains separated by the same
flags and provider contracts.

| PR | Scope | Behavior change |
| --- | --- | --- |
| 1 | Baseline trace IDs, packaging worker path/smoke | None intended |
| 2 | Provider types, fake contract suites | None |
| 3 | Settings migration, credential profiles, dedicated IPC | Setup UI only; local remains active |
| 4 | Event bus, reducer, cancellation generation behind flag | None when flag off |
| 5 | Current local STT/TTS adapters and registry | Equivalent local behavior |
| 6 | `AudioWorklet` capture/ring and compatibility batch buffer | Flagged capture change |
| 7 | Streaming local STT with batch fallback | Flagged latency improvement |
| 8 | Unified speaker/TTS path | Flagged playback change |
| 9 | First cloud STT adapter + consent/indicator | Opt-in only |
| 10 | First cloud TTS adapter + voice catalog | Opt-in only |
| 11 | Duplex governor/natural barge-in | Qualified canary only |
| 12 | Structured tool registry and bound permissions | Safety change behind migration flag |
| 13 | Hybrid selector, circuits, diagnostics, rollout controls | `auto` off initially |

Do not combine first cloud STT and cloud TTS adapters in one PR; their privacy, cancellation, and fallback surfaces differ.

## 20. Verification commands and evidence

The automated release gate used for the current implementation is:

```powershell
npm run test:voice
npm run build:main
npm run build:preload
npm run build:mascot
npm run build:panel
npm run build:voice-mcp
```

It must report all 86 voice harnesses passing and every production build
completing. Packaging is a separate release/manual gate because it fetches and
bundles runtime models:

```powershell
npm run package
```

Additionally capture:

- relevant focused harness output;
- diff/stat and changed-file list;
- feature-flag/default migration result;
- latency before/after for affected stages;
- privacy/credential redaction evidence for provider work;
- clean-machine result for packaging changes;
- manual ear-test checklist for capture, TTS, and duplex changes.

Networked live tests must identify provider/profile by non-secret label, record region/network class, and avoid transcript/audio in attached logs.

## 21. Manual acceptance matrix

| Scenario | Required result |
| --- | --- |
| Local/local offline | Full push-to-talk turn succeeds after installed models are warm |
| Wake mode local/local | No network; wake and ride-along work; mic indicator accurate |
| Cloud STT + local TTS | Cloud indicator during STT only; local spoken reply |
| Local STT + cloud TTS | No microphone upload; cloud indicator during TTS request/playback |
| Cloud/cloud | Both disclosures enabled; provider identities visible |
| Cloud credential revoked | Clear action; circuit opens; allowed local fallback only |
| Network lost mid-STT | Bounded replay to local if allowed; one final turn |
| Network lost mid-TTS before audio | Whole segment synthesized locally once if allowed |
| Network lost mid-TTS after audio | No repeated sentence; visual/degraded continuation |
| Stop while thinking | LLM/providers abort; no later speech |
| Stop while speaking | Speaker mutes within target; late cloud/local frames dropped |
| Correction during speech | Old generation cancelled; replacement transcript controls next reply |
| Manual long-form turn | First `Ctrl+Alt+F` starts recording; 3–4 second pauses do not submit; second hotkey submits exactly once |
| Hands-free thinking pause | A 2–3 second pause remains listening; a completed utterance ends only after the adaptive margin |
| Correction while thinking/speaking | One hotkey cancels old work and immediately shows recording; speak correction; second hotkey submits |
| Exact “What is the time?” | Local answer is spoken without model startup; follow-up listening resumes |
| Repeated ordinary questions | First non-local turn may be cold; compatible following Haiku turns log `model.lane` reuse |
| NVIDIA ordinary question | Explicit consent + validated profile routes streaming text to the selected/catalog-routed model |
| NVIDIA reasoning response | Reasoning deltas are neither displayed nor spoken; only final text reaches TTS |
| NVIDIA interruption | HTTP/SSE request aborts and no late cloud text reaches speech |
| NVIDIA failure before output | Claude fallback occurs only when enabled |
| NVIDIA failure after output | No fallback and no duplicated answer |
| NVIDIA tool/connector request | Route stays on Claude's exact permission-controlled lane |
| Permission request then “yes” | Only exact bound invocation runs once |
| Permission request then interruption | Approval invalid; old action does not run |
| Window recreation | State/provider indicator/active interaction rehydrate |
| Device hot-swap | Explicit continuation or safe idle; never unintended output device |
| Portable clean machine | Python worker/Kokoro/models/resources resolve without source tree |

### 21.1 Behavior audit during a physical test

Foxy writes the durable audit to
`%APPDATA%\foxy\logs\audit-YYYY-MM-DD.log`. Tail only voice records while
reproducing a turn:

```powershell
$log = Join-Path $env:APPDATA "foxy\logs\audit-$(Get-Date -Format yyyy-MM-dd).log"
Get-Content $log -Wait | Select-String "\[VOICE\]"
```

Record the wall-clock test time, trigger (`manual`, wake, or hands-free),
expected result, actual result, microphone/headset/speaker class, and whether
the turn was cold or warm. Do not add transcript or audio content to bug
reports. Correlate by `traceId`; inspect `capture.*`, `endpoint.*`, state,
provider outcome, cancellation, `model.lane`, latency, duplex, and rollout
events. If a flag returns to false, first look for the corresponding automatic
rollback event instead of treating the settings write as the root cause.

The `better-sqlite3` `NODE_MODULE_VERSION` error is unrelated to voice capture
but should be repaired before broader app testing with `npm run rebuild`, using
the Electron/Node version that launches Foxy.

## 22. Approval gates and unresolved decisions

The adapters and policy code exist, but these capabilities remain disabled
until owner/security acceptance at their gates:

1. Local incremental STT engine and license.
2. First cloud STT provider, region, retention, pricing, and data terms.
3. First cloud TTS provider, voice rights, retention, pricing, and data terms.
4. Credential profile UX and enterprise policy source.
5. Sensitive-read consent granularity.
6. Minimum supported hardware and local resource budgets.
7. Natural barge-in acoustic thresholds and eligible-device policy.
8. Final transcript/history retention default.

These gates block enablement and rollout, not compilation or deterministic
contract tests. No cloud leg may transmit data merely because the adapter is
installed.

## 23. Completion checklist

- [x] Current local voice behavior is captured by tests and baseline telemetry.
- [ ] Portable local voice works on a clean machine.
- [x] Provider contracts and deterministic fakes exist.
- [x] Local/local is the migration/default configuration.
- [x] Credentials are OS-encrypted and never exposed to renderer/settings/logs.
- [x] One reducer owns all six dialogue states.
- [x] Generation cancellation blocks all late output.
- [x] Audio capture and local STT are streaming and bounded.
- [x] Local TTS and speaker use normalized frames/backpressure.
- [x] Cloud STT is independently opt-in and locally wake-gated.
- [x] Cloud TTS is independently opt-in and receives speakable text only.
- [x] Fallback cannot widen privacy or duplicate transcript/audio/action.
- [x] Barge-in flushes speaker first and cancels all eligible providers.
- [x] Tool writes require invocation-bound authorization.
- [x] Provider/state/latency/privacy observability passes redaction tests.
- [ ] Physical acoustic and manual ear gates pass.
- [x] Fault-injection and automated soak gates pass; acoustic/manual ear gates remain.
- [x] Feature flags and automatic rollback are proven by deterministic tests.
- [x] Engineering documentation and privacy boundaries match implementation.
