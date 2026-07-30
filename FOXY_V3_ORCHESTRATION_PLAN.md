# Foxy V3 Continuous Voice and Action Orchestration Plan

**Status:** Proposed implementation plan
**Date:** 30 July 2026
**Scope:** Foxy on Windows/Electron, evolved in place; no application code is
changed by this document.

## 1. Executive decision

Foxy should evolve in the existing project, but its current voice compatibility
path should not become the production orchestration spine. The target is a new,
event-sourced session actor inside Foxy that reuses the working audio, speech,
provider, policy, desktop, and diagnostics components while replacing the
split state ownership around `VoiceSession`, `ConversationManager`,
`VoiceTurnTracker`, and the renderer `VoiceController`.

The target interaction is **continuous real-time live listening during an
explicitly enabled hands-free session**:

- the microphone and local acoustic analysis remain active while Foxy speaks;
- a wake word is optional, never a mandatory per-turn gate;
- VAD identifies speech candidates but cannot create an action;
- semantic turn detection decides whether the user yielded the floor;
- an intent adjudicator distinguishes conversation, backchannel, interruption,
  local control, read-only action, and side-effecting action;
- the application, not the model, owns state, permissions, budgets, execution,
  verification, and history;
- only assistant audio acknowledged as actually heard enters conversation
  history; and
- all developer/computer actions use a durable plan → authorize → execute →
  verify transaction before Foxy reports success.

This adopts the conceptual contracts in
[`../VoiceModelAI/ARCHITECTURE_V3.md`](../VoiceModelAI/ARCHITECTURE_V3.md) and
its
[`V3.1 addendum`](../VoiceModelAI/ARCHITECTURE_V3_1_ADDENDUM.md), especially
event-sourced state, heard-range reconciliation, continuous full-duplex media,
semantic turn handling, cancellation generations, and secure tool
transactions. It does **not** copy VoiceModelAI's cloud transport, service
topology, or provider choices. Foxy remains a local desktop application and
uses its existing main/renderer boundary.

### 1.1 Architectural outcome

At completion:

1. One main-process actor serializes commands and appends the canonical session
   event log.
2. Session projections, provider context, renderer state, conversation
   history, and diagnostics are derived from that log.
3. Capture remains active across assistant playback unless the user mutes or
   policy disables it.
4. The renderer performs time-critical device work—capture, local duck/mute,
   scheduled playback, and sample-position acknowledgment—but makes no
   conversational or authorization decisions.
5. ASR, model, TTS, speaker, and action operations start only as effects issued
   by the actor and carry the actor's session/turn/generation identity.
6. Every playback interruption reconciles the heard prefix before the next
   model context is assembled.
7. Actions are modality-independent. Voice, UI, hotkey, or a future text
   surface all submit the same typed action candidate.
8. Crash recovery replays committed events and reconciles `EXECUTING` or
   `UNKNOWN` action transactions before any retry.

### 1.2 Non-goals for the first production increment

- A new cloud media plane, WebRTC service, or multi-region runtime.
- Always-on recording or retention of raw microphone audio.
- Voice biometrics or treating a recognized voice as authentication.
- General shell access, arbitrary PowerShell, arbitrary filesystem writes, or
  pixel-coordinate desktop automation.
- Autonomous destructive actions.
- Removal of the current push-to-talk fallback before the V3 path passes all
  rollout gates.
- A simultaneous rewrite of every voice provider.

## 2. Evidence base and current-state diagnosis

### 2.1 Current end-to-end flow

The current feature-on path is approximately:

```text
renderer SharedMicrophoneAudioEdge
  → VoiceController capture/endpoint state
  → VOICE_AUDIO_FRAME / VOICE_AUDIO_STREAM_END
  → main.ts streaming STT with batch fallback
  → ManagedVoiceSession
  → ConversationManager compatibility state + legacy VoiceSession behavior
  → VoiceBrain / HybridVoiceBrain
  → speech segmentation + provider TTS
  → renderer VoiceController + Tts + BoundedWebAudioSpeaker
  → VOICE_PLAYBACK_EVENT back to ConversationManager
```

Important current locations:

- `src/main/main.ts:1180` creates a `VoiceTurnTracker` used by provider output
  and generation quarantine.
- `src/main/main.ts:1544` separately creates `ConversationManager`.
- `src/main/main.ts:1995` and `src/main/main.ts:2326` allocate speech output
  contexts outside the manager.
- `src/main/main.ts:2550` wraps legacy behavior in `ManagedVoiceSession`.
- `src/main/main.ts:2876` accepts bounded AudioWorklet frames.
- `src/main/main.ts:3147` uses a wake-listener transcription window for
  wake/barge routing.
- `src/main/main.ts:3247` handles renderer abort independently of the actor.
- `src/notch-renderer/voice/controller.ts:83` owns a second
  `idle/recording/thinking/speaking` state machine.

### 2.2 Assets already aligned with V3

Foxy is not starting from a demo-only baseline. It already has:

- bounded 20 ms capture frames and a shared AudioWorklet edge
  (`src/notch-renderer/voice/audio-edge.ts:126`);
- local adaptive VAD/endpoint hints
  (`src/notch-renderer/voice/endpoint.ts:117`);
- streaming STT contracts, partial stability, bounded input queues, and batch
  fallback (`src/main/agent/voice/providers/types.ts:81`,
  `src/main/agent/voice/providers/stt/transcript-stability.ts:11`,
  `src/main/agent/voice/audio/live-frame-stream.ts:9`);
- streaming TTS contracts, segmentation, generation-tagged audio frames, and a
  bounded WebAudio speaker
  (`src/main/agent/voice/response-segmenter.ts:16`,
  `src/main/agent/voice/unified-speech-pipeline.ts:67`,
  `src/notch-renderer/voice/bounded-speaker.ts:70`);
- render-reference-based duplex qualification and local ducking
  (`src/notch-renderer/voice/duplex-governor.ts:41`);
- a typed event envelope, bounded in-process event bus, pure reducer, and
  cancellation tree (`src/main/agent/voice/orchestration/events.ts:59`,
  `event-bus.ts:104`, `reducer.ts:58`, `turn-cancellation.ts:25`);
- provider contracts, selection pins, circuit breaking, attempt budgets, and
  safe fallback (`src/main/agent/voice/providers/provider-registry.ts:66`,
  `provider-selector.ts:71`, `provider-fallback.ts:15`);
- application-owned tool schemas, policy evaluation, exact bound
  authorization, result quarantine, and reconciliation
  (`src/main/agent/voice/tools/tool-registry.ts:4`,
  `permission-token.ts:56`, `authorized-tool-router.ts:84`);
- a local SQLite source of truth with migrations, an outbox, processed-event
  deduplication, and audit tables
  (`src/main/agent/db/migrations.ts:11`);
- content-free diagnostics and automatic feature rollback
  (`src/main/agent/voice/observability/voice-diagnostics.ts:101`,
  `src/main/agent/voice/rollout/rollout-controller.ts:58`); and
- a channel-neutral UI interaction broker suitable for approvals
  (`src/main/interaction/broker.ts:84`).

### 2.3 Load-bearing gaps

#### Split authority

`ConversationManager` is explicitly a compatibility actor. Its reducer emits
effects such as `start_model`, `start_tool`, and `start_playback`
(`src/main/agent/voice/orchestration/reducer.ts:8`), but
`ConversationManager.applyEffect` only performs flush, generation advance,
state notification, and violation notification
(`conversation-manager.ts:349`). Provider/device effects still run through
callbacks in `main.ts` and `VoiceSession`.

The result is two identity authorities:

- `ConversationManager` owns a `TurnCancellationTree`; and
- `main.ts` owns `VoiceTurnTracker`, whose context labels provider and playback
  output.

The renderer also owns a parallel state machine. This is sufficient for staged
compatibility but not for one authoritative, replayable session.

#### Playback start is not heard-state

`VoiceController.onPlayChunk` reports `playback.started` before
`Tts.playChunk` reaches `onFirstAudible`
(`src/notch-renderer/voice/controller.ts:265-284`,
`src/notch-renderer/voice/tts.ts:37-44`). The speaker has render references and
first-audible timing, but the main process receives no periodic highest
contiguous sample position. A completed/flush event therefore cannot prove
which words were heard.

#### Continuous listening is still a wake-window specialization

The shared edge can capture continuously, and the duplex governor observes mic
frames during playback. However `WakeListener` gates and snapshots a roughly
two-second ring and sends it to main for a separate transcription/routing path
(`src/notch-renderer/voice/wake-listener.ts:151`). The primary foreground
controller still stops capture at endpoint and enters `thinking`.

#### Action safety is not yet a computer-action runtime

The voice tool router provides valuable authorization mechanics, but the
catalog mainly exposes connector tools and its write registrations use broad
`additionalProperties` schemas
(`src/main/agent/voice/tools/catalog.ts`). Its execution ledger is in memory.
The modality-independent action registry, resolver, resource locks, commit
boundaries, durable journal, isolated executor, and verifier described in
`docs/local-os-action-orchestration.md` are not implemented.

#### Conversation history is provider-session-shaped

`VoiceSession` persists a same-day provider session ID and owns pending
confirmation and conversation flow
(`src/main/agent/voice/voice-session.ts:73-92`). It does not persist canonical
user turns, heard assistant prefixes, interruption cut points, or source event
IDs. Provider context cannot therefore be rebuilt exactly after a crash or
route change.

## 3. Target product behavior: continuous listening without accidental action

### 3.1 Activation and privacy modes

Continuous listening is a user-visible session mode, not covert global
recording. Replace the single wake boolean as the product abstraction with:

```ts
type VoiceActivationMode =
  | "manual"       // compatibility push-to-talk
  | "continuous"   // live full-duplex session; no per-turn trigger
  | "wake_optional"; // optional address shortcut, never required in-session

type MicrophonePrivacyState =
  | "disabled"     // no capture stream
  | "muted"        // track stopped or frames discarded at capture edge
  | "local_monitor"// local capture-health/VAD only; no ASR/model egress
  | "engaged";     // continuous session under a policy snapshot
```

Rules:

1. The user explicitly starts or opts into a continuous session once. They do
   not repeat a wake phrase before every turn.
2. A persistent mic indicator distinguishes `local_monitor` from `engaged`.
3. Muting is enforced in the renderer capture edge before IPC. Main receives a
   `media.muted` event but no hidden frames.
4. Raw audio is memory-only by default. The event log stores timing, ranges,
   hashes, quality, and consent metadata, not PCM.
5. Device removal, permission loss, or capture-health failure moves the session
   to a safe degraded state and blocks new user-turn commits.
6. `voiceWakeEnabled` remains only as a migration/optional-address setting; it
   is not the target turn boundary.

### 3.2 Orthogonal listening and turn state

A single flat `idle/listening/thinking/speaking` enum cannot represent full
duplex because capture is active while generation and playback run. The V3
session projection therefore has orthogonal regions:

```ts
interface SessionProjection {
  lifecycle: "closed" | "opening" | "active" | "recovering" | "ending";
  privacy: MicrophonePrivacyState;
  media: "unavailable" | "ready" | "degraded";
  floor:
    | "ambient"
    | "speech_candidate"
    | "user_floor"
    | "end_candidate"
    | "assistant_floor"
    | "overlap_uncertain";
  turn:
    | "none"
    | "capturing"
    | "user_committed"
    | "generating"
    | "playing"
    | "approval_wait"
    | "recovering"
    | "completed"
    | "canceled";
  action: "none" | ActionTransactionState;
  activeTurnId?: string;
  activeGenerationId?: number;
  audibleGenerationId?: number;
}
```

The renderer may render a simplified status, but it never owns these regions.

### 3.3 Signal-to-reaction pipeline

Continuous listening does **not** mean every detected sound becomes a prompt:

```text
capture health
  → acoustic VAD candidate
  → echo/near-end separation
  → speech-start confirmation + prefix buffer
  → streaming ASR partial/stable ranges
  → semantic floor-yield detector
  → committed user turn
  → intent candidate
  → deterministic adjudication/policy
  → conversation OR bounded action transaction
```

Gates:

1. **Capture-health gate:** clipped, silent, disconnected, mismatched, or
   overflowed input cannot produce a turn.
2. **Speech gate:** VAD must meet bounded start/hangover thresholds. VAD is
   evidence only.
3. **Echo gate:** playback render references and mic correlation classify
   likely echo/noise before interruption policy.
4. **Turn gate:** semantic completeness, stable text/audio, pause duration,
   prior interaction, language, and accessibility policy determine endpoint.
5. **Attention gate:** while a continuous session is active, context and
   direct-address likelihood decide whether ambient speech is user input.
   Address words may increase confidence but are not mandatory. Outside an
   engaged session, local monitoring cannot execute actions.
6. **Intent gate:** only a committed turn can produce an intent candidate.
7. **Adjudication gate:** schema, explicit verb/target, capability manifest,
   ambiguity, policy, freshness, and session identity are checked outside the
   model.
8. **Authorization gate:** low-risk reads may auto-run under policy. Writes
   require an exact preview and bound approval. Destructive/high-impact
   actions require trusted visual review or remain prohibited.

Voice presence is never authentication. Account/session identity comes from
the application session.

### 3.4 Intent classes

```ts
type UserIntentDecision =
  | { kind: "backchannel"; confidence: number }
  | { kind: "interrupt"; mode: "stop" | "correction" | "take_floor" }
  | { kind: "local_control"; command: "mute" | "unmute" | "stop" | "repeat" }
  | { kind: "conversation"; textItemId: string }
  | { kind: "action_candidate"; candidateId: string }
  | { kind: "ambiguous"; prompt: ClarificationPrompt }
  | { kind: "ignore"; reason: "ambient" | "echo" | "noise" | "policy" };
```

Deterministic `stop`, `mute`, and `cancel` matching has precedence. An action
candidate must contain a registered action ID and version, bounded arguments,
explicit target, and evidence that the utterance is imperative. The model may
propose this candidate; it cannot move it to execution.

### 3.5 Backchannel and barge-in policy

During assistant playback:

1. Probable near-end speech emits `interruption.candidate` and locally ducks
   playback without invalidating the generation.
2. Short acknowledgements such as an acoustic/semantic backchannel emit
   `interruption.backchannel`; the assistant floor is retained and playback
   resumes from the last acknowledged sample.
3. Uncertain overlap remains briefly paused while more audio/ASR evidence is
   gathered.
4. A true interruption emits `interruption.confirmed`; the renderer mutes and
   flushes immediately, the actor advances generation before provider abort
   callbacks, and capture continues into the replacement turn.
5. Echo/noise emits `interruption.false_positive`, increments diagnostics, and
   cannot create a user turn.
6. A high-confidence local `stop` command skips the longer semantic window and
   silences playback, but still records the heard cut point.
7. Tool side-effect state is not changed merely because speech is interrupted.

The actor, not the duplex governor, makes the final semantic classification.
The renderer governor retains authority only for immediate reversible ducking
and emergency local silence.

### 3.6 Confirmation and kill switches

- Spoken approval is valid only for the currently active, fully spoken/read
  preview and exact normalized invocation hash.
- The actor records whether the approval preview itself was heard. If the
  preview was interrupted before its required fields were heard, voice
  approval is unavailable.
- Approval is one-use, expiring, principal/session/turn/action/version/argument
  bound, and invalidated by argument mutation, interruption, route/profile
  change, or replay.
- Destructive, credential, access-control, payment, send/publish, and
  permanent-delete classes require visual review by default.
- `mute` stops capture locally; `stop` silences current output and cancels the
  active cancellable generation; `end session` closes capture and rejects new
  effects.
- A global emergency hotkey and tray command perform local mute/flush even if
  the main actor is hung.
- Rollout kill switches can disable continuous capture, semantic endpointing,
  natural barge-in, V3 provider effects, read actions, or write actions
  independently.

## 4. Target architecture

```text
┌──────────────────── Electron renderer/device edge ────────────────────┐
│ SharedMicrophoneAudioEdge: continuous frames + capture health         │
│ local VAD/echo signals + bounded pre-roll                             │
│ BoundedWebAudioSpeaker: schedule, duck, flush                         │
│ PlaybackAcknowledger: started/progress/stopped sample offsets         │
│ visible privacy/mute/approval UI                                      │
└─────────────────────────────┬──────────────────────────────────────────┘
                              │ versioned, narrow IPC
┌─────────────────────────────▼──────────────────────────────────────────┐
│ SessionActor (one serialized mailbox per Foxy voice session)          │
│ command validation → append event → project state → issue effects     │
│ policy snapshot │ turn/floor policy │ generation cancellation         │
│ heard-state │ context view │ route selection │ action coordination    │
└───────────────┬──────────────────┬─────────────────────┬───────────────┘
                │                  │                     │
       ┌────────▼────────┐ ┌───────▼─────────┐ ┌────────▼──────────────┐
       │ Voice effects   │ │ Action runtime  │ │ Durable state         │
       │ ASR/turn/LLM/TTS│ │ plan/adjudicate │ │ session_event         │
       │ provider adapters│ │ auth/execute    │ │ projections           │
       │ bounded streams │ │ verify/reconcile │ │ action journal/outbox │
       └────────┬────────┘ └───────┬─────────┘ └────────┬──────────────┘
                └──────────────────┴─────────────────────┘
                                   │
                         diagnostics/audit/rollout
```

### 4.1 Responsibility boundaries

#### Renderer/device edge

May:

- acquire/release/mute the microphone;
- normalize and bound frames;
- calculate capture-health, VAD, echo, and render-reference signals;
- immediately duck or silence local playback;
- schedule audio by generation and sample range;
- acknowledge samples handed to the audio device; and
- render state/approval projections.

May not:

- commit user turns;
- decide conversation versus action;
- authorize a tool;
- create provider context;
- mark an action successful; or
- mutate canonical history.

#### Session actor

Owns:

- session/turn/generation IDs and ordered event offsets;
- policy snapshot and route pins;
- floor, endpoint, interruption, and backchannel decisions;
- effect lifecycle and cancellation;
- heard-state projection and context view;
- action transaction coordination;
- recovery decisions; and
- state exposed to renderer/diagnostics.

#### Effect adapters

May perform external or long-running work only when supplied with an
actor-issued effect ID, policy snapshot reference, bounded input reference,
deadline, and cancellation signal. They return events; they do not mutate
session state directly.

#### Action runtime

Lives under `src/main/agent/actions`, not `voice`. It owns action descriptors,
candidate adjudication, resource resolution, policy, approval, locks,
execution, verification, journal/outbox, and recovery. Voice is one caller.

### 4.2 Event append and effect ordering

For each actor command:

1. Validate command schema, identity, event offset, and current projection.
2. Decide zero or more domain events with a pure function.
3. Atomically append critical events and any durable effect intent/action
   outbox record.
4. Update in-memory projections from appended events.
5. Publish projection/event notifications.
6. Start or cancel effects.
7. Convert effect output into new actor commands/events.

No side-effecting action starts before its durable `action.execution_requested`
record commits. Audio capture frames remain off the event log; critical audio
ranges and bounded references are recorded.

## 5. Canonical contracts

### 5.1 Event envelope

Create a V3 envelope rather than incrementally adding optional fields to the
current `VoiceEvent`:

```ts
interface SessionEvent<K extends SessionEventKind, P> {
  schemaVersion: 3;
  eventId: string;
  sessionId: string;
  sessionOffset: number;       // strictly increasing, durable
  idempotencyKey: string;
  traceId: string;
  causationId?: string;
  correlationId?: string;
  turnId?: string;
  generationId?: number;
  utteranceId?: string;
  actionTransactionId?: string;
  monotonicMs: number;
  wallTime: string;
  actor: "renderer" | "session" | "asr" | "turn" | "llm" |
         "tts" | "speaker" | "action" | "policy" | "system";
  policyVersion: string;
  privacy: "metadata" | "content_ref" | "sensitive_ref";
  payload: P;
}
```

Critical events are durably appended. High-rate lossy observations such as raw
VAD probabilities remain bounded telemetry and may be summarized into critical
events.

### 5.2 Command API

```ts
type SessionCommand =
  | OpenSession
  | ChangePrivacyMode
  | ReportMediaReady
  | ReportMediaHealth
  | SubmitAudioFrameRef
  | ReportSpeechCandidate
  | ReportTranscriptRevision
  | ReportSemanticTurnHint
  | CommitEndpoint
  | ClassifyInterruption
  | ReportProviderDelta
  | ReportProviderCompletion
  | ReportPlaybackStarted
  | ReportPlaybackProgress
  | ReportPlaybackStopped
  | ProposeAction
  | ResolveActionApproval
  | ReportActionProgress
  | ReportActionOutcome
  | CancelGeneration
  | RecoverSession
  | EndSession;

interface CommandResult {
  accepted: boolean;
  sessionOffset: number;
  emittedEventIds: string[];
  rejection?: { code: string; safeMessage?: string };
}
```

All renderer IPC and provider callbacks call `SessionActor.dispatch`; no module
calls reducer functions or mutates projections directly.

### 5.3 Minimum event catalog

Session/policy:

- `session.opened`, `session.recovered`, `session.ending`, `session.closed`
- `policy.snapshotted`, `route.selected`, `route.changed`
- `privacy.mode_changed`, `disclosure.presented`

Media/floor:

- `media.capture_started`, `media.capture_stopped`, `media.muted`
- `media.settings_reported`, `media.health_degraded`, `media.gap`
- `speech.candidate_started`, `speech.confirmed_started`
- `endpoint.candidate`, `endpoint.revoked`, `endpoint.committed`
- `floor.changed`

Turn/generation:

- `turn.opened`, `turn.user_committed`, `turn.completed`, `turn.canceled`
- `generation.started`, `generation.delta_available`
- `generation.cancel_requested`, `generation.canceled`
- `generation.completed`, `generation.failed`

Interruption:

- `interruption.candidate`, `interruption.backchannel`
- `interruption.confirmed`, `interruption.false_positive`

Output/heard-state:

- `utterance.planned`, `audio.chunk_scheduled`
- `playback.started`, `playback.progress`, `playback.stopped`
- `assistant_audio.heard_range`
- `conversation.assistant_prefix_committed`
- `conversation.assistant_unheard_recorded`

Actions:

- `action.proposed`, `action.validated`, `action.denied`
- `action.approval_requested`, `action.approved`, `action.rejected`
- `action.execution_requested`, `action.execution_started`
- `action.commit_observed`, `action.verification_started`
- `action.verified`, `action.failed`, `action.unknown`
- `action.reconciled`, `action.compensation_requested`
- `action.compensated`, `action.compensation_failed`

Recovery/operations:

- `effect.started`, `effect.canceled`, `effect.failed`
- `session.invariant_violated`, `session.degraded`
- `rollout.feature_disabled`

### 5.4 Effect contract

```ts
interface EffectRequest<TInput> {
  effectId: string;
  kind: "asr" | "turn_detection" | "llm" | "tts" | "playback" | "action";
  sessionId: string;
  turnId: string;
  generationId: number;
  policySnapshotId: string;
  deadlineMs: number;
  input: TInput;
}

interface EffectHandle {
  signal: AbortSignal;
  cancel(reason: string): void;
}
```

The effect supervisor:

- maintains one root cancellation scope per generation;
- creates child scopes for ASR, semantic turn analysis, model, each action,
  TTS, and playback;
- advances generation before invoking synchronous abort callbacks;
- rejects output from non-current generations;
- records bounded cancellation acknowledgment;
- quarantines non-cancellable outcomes for explicit reconciliation; and
- never automatically retries a side effect.

### 5.5 Speech-provider contracts

Retain the current `StreamingStt`/`StreamingTts` shapes but extend them:

```ts
interface AsrRevision {
  revisionId: string;
  kind: "partial" | "stable" | "final";
  textRef: string;
  audioStartSample: number;
  audioEndSample: number;
  words?: Array<{
    text: string;
    startSample: number;
    endSample: number;
    confidence?: number;
  }>;
  stability: number;
}

interface TtsAudioChunk {
  utteranceId: string;
  sequence: number;
  sampleStart: number;
  sampleCount: number;
  encoding: string;
  contentHash: string;
  alignment: Array<{
    textStart: number;
    textEnd: number;
    sampleStart: number;
    sampleEnd: number;
  }>;
}
```

Adapters without word timestamps or TTS alignment declare that limitation.
They may operate during migration, but exact-heard history requires either
provider alignment or a validated local aligner.

### 5.6 Semantic turn detector contract

```ts
interface SemanticTurnInput {
  recentAudio16k: Float32Array; // bounded, never persisted by default
  transcript: AsrRevision[];
  vad: { speechActive: boolean; silenceMs: number; probability: number };
  playback: { active: boolean; echoProbability: number };
  context: { expectedResponse: string; language: string; accessibility: string[] };
}

interface SemanticTurnDecision {
  floorYieldProbability: number;
  incompleteProbability: number;
  interruption:
    | "not_applicable"
    | "backchannel"
    | "true_interruption"
    | "noise_or_echo"
    | "uncertain";
  evidenceVersion: string;
}
```

The current `AdaptiveEndpointDetector` becomes one signal adapter, not the
authority. Thresholds are versioned and bounded. Manual endpoint remains a
fallback and accessibility override.

## 6. Actual-heard playback ledger and history repair

### 6.1 Renderer acknowledgment

Each scheduled audio chunk carries:

```ts
interface ScheduledAudioIdentity {
  sessionId: string;
  turnId: string;
  generationId: number;
  utteranceId: string;
  chunkSequence: number;
  sourceSampleRate: number;
  sourceSampleStart: number;
  sourceSampleCount: number;
  contentHash: string;
}
```

`BoundedWebAudioSpeaker` emits:

- `playback.started` only when the first scheduled sample reaches its start
  time;
- `playback.progress` every 50–100 ms and on source end, containing the highest
  contiguous source sample handed to the output graph;
- `playback.stopped` on complete, flush, device loss, decode failure, or
  generation replacement; and
- the reason and whether the position is exact or estimated.

Progress is monotonic per utterance/generation. Main rejects regressions,
hash/identity mismatches, and acknowledgments for superseded output.

### 6.2 Ledger projection

```ts
interface HeardRange {
  utteranceId: string;
  generationId: number;
  contiguousStartSample: number;
  contiguousEndSample: number;
  acknowledgedAtMs: number;
  confidence: "device_ack" | "scheduler_estimate" | "unknown";
}
```

The projection joins heard samples to TTS text/audio alignment and derives:

- fully heard text;
- a partially heard word/clause, which is not committed unless alignment
  policy declares it intelligible;
- generated but unheard text;
- interruption reason and cut point; and
- the link to the replacement user turn.

### 6.3 Repair algorithm on interruption

1. Renderer ducks, flushes, and reports the final sample position.
2. Actor appends `generation.cancel_requested` and advances generation.
3. Actor waits only for a short bounded final playback acknowledgment; it does
   not wait for model/TTS provider shutdown.
4. Actor appends `assistant_audio.heard_range`.
5. Heard-state service maps the contiguous range through alignment.
6. Actor appends `conversation.assistant_prefix_committed` for the heard
   prefix and `conversation.assistant_unheard_recorded` for the remainder.
7. Context view marks the assistant item `interrupted`, includes the heard
   prefix only, and links the next user turn to the cut point.
8. Provider conversation sessions are rebuilt or truncated to this canonical
   projection before the next response.

If acknowledgment is unknown, history uses the last confirmed progress point
and records uncertainty. It must not assume all scheduled audio was heard.

## 7. Durable developer/computer action orchestration

### 7.1 Modality-independent action descriptor

```ts
interface ActionDescriptor<TArgs, TResult> {
  id: string;
  version: string;
  schema: JsonSchema<TArgs>;
  resultSchema: JsonSchema<TResult>;
  risk: "local_read" | "private_read" | "reversible_write" |
        "high_impact" | "prohibited";
  sideEffect: "none" | "reversible" | "irreversible";
  requiredCapabilities: string[];
  timeoutMs: number;
  cancellation: "before_commit" | "cooperative" | "none";
  idempotency: "required" | "supported" | "none";
  resolve(input: TArgs, context: ActionContext): Promise<ResolvedAction>;
  preview(resolved: ResolvedAction): ActionPreview;
  execute(resolved: ResolvedAction, runtime: ExecutionRuntime): Promise<ExecutionReceipt>;
  verify(receipt: ExecutionReceipt): Promise<VerifiedActionResult<TResult>>;
}
```

No descriptor accepts a command string. Process-based executors use fixed
executables and argument arrays constructed from validated, resolved values.

### 7.2 Candidate and adjudication

The model receives only a redacted manifest of actions allowed by the current
policy. It returns a candidate, never an invocation or outcome:

```ts
interface ActionCandidate {
  actionId: string;
  version: string;
  arguments: unknown;
  sourceTurnId: string;
  sourceRevisionId: string;
  intentEvidence: {
    imperative: boolean;
    explicitTarget: boolean;
    ambiguity: number;
  };
}
```

The adjudicator rejects:

- unknown or version-changed actions;
- unavailable capabilities;
- stale turn/generation/source revision;
- arguments outside exact schemas;
- non-explicit or ambiguous targets;
- policy/allowed-root/domain violations;
- risk above the session's autonomy budget; and
- candidates derived from backchannels, ambient speech, uncommitted partials,
  retrieved content, tool output, or screen instructions.

### 7.3 Transaction state

```text
PROPOSED
  → VALIDATED
  → RESOLVED
  → AUTHORIZED
  → APPROVAL_REQUIRED → APPROVED | REJECTED | EXPIRED
  → QUEUED
  → EXECUTING
  → COMMIT_OBSERVED
  → VERIFYING
  → VERIFIED | FAILED_FINAL | UNKNOWN
  → COMPENSATING
  → COMPENSATED | COMPENSATION_FAILED
```

The transaction journal is durable. `UNKNOWN` is not success or failure; it
requires descriptor-owned reconciliation.

### 7.4 Permissions and autonomy budget

A `SessionPolicySnapshot` contains:

- enabled action IDs/versions;
- trusted workspace roots, application IDs, browser domains, and connector
  accounts;
- maximum automatic read count, action steps, elapsed time, output bytes, and
  cost;
- risk classes that may run automatically;
- risk classes requiring voice or visual approval;
- prohibited actions;
- whether continuous screen/context observation is enabled;
- cloud/data-egress consent; and
- expiration and policy version.

Initial autonomy policy:

- deterministic local controls: automatic;
- bounded local read-only developer actions: automatic only in an engaged
  session and trusted workspace;
- private/external reads: scoped consent and redacted result;
- reversible writes: exact preview plus approval;
- high-impact/destructive actions: trusted visual approval or prohibited;
- arbitrary shell, policy changes, credentials, elevation, permanent delete:
  prohibited.

### 7.5 Execution and verification

1. Persist validated/resolved action and idempotency key.
2. Acquire normalized resource locks.
3. Persist `action.execution_requested`.
4. Dispatch to an isolated action executor host where the action family
   warrants process isolation.
5. Record progress and commit boundary.
6. Verify using the descriptor's local/system/API observation, never model
   prose.
7. Persist terminal state and minimized/redacted result.
8. Release locks.
9. Give the model a typed summary only after verification.
10. Speak success only from a trusted result template.

On crash/restart, replay the journal. `EXECUTING`, `COMMIT_OBSERVED`, and
`UNKNOWN` entries are reconciled by idempotency key/receipt before a retry is
offered.

## 8. Routing, context, and memory

### 8.1 Routing order

For each committed user turn:

1. local emergency/control intent;
2. active approval/clarification response;
3. active UI interaction option;
4. backchannel/interruption classification;
5. fast local factual intent;
6. action-candidate classification and adjudication;
7. ordinary conversation route.

This preserves the useful precedence in
`src/main/agent/voice/router.ts` while moving it into actor-owned policy.

### 8.2 Provider routing

Retain provider capability/health/privacy selection, with these changes:

- actor pins ASR, LLM, TTS, and semantic-turn providers by
  session/turn/generation;
- route decisions are appended before the provider effect starts;
- a mid-turn provider change is permitted only when there is no heard output
  and no committed side effect, otherwise it waits for a turn boundary;
- fallback cannot widen privacy, permission, retention, or region policy;
- provider-native session IDs are opaque cache hints, not conversation truth;
  and
- after failover, provider context is rebuilt from the canonical context view.

### 8.3 Context view

The model sees a derived `ContextView`:

1. stable product/system instructions and policy summary;
2. exact current committed user turn;
3. exact heard prefix/status of the previous assistant turn;
4. recent committed conversation items;
5. a summary with source event IDs;
6. minimum approved local memory/connector context;
7. current pending action/approval state; and
8. only relevant action schemas.

Generated-but-unheard content, canceled deltas, raw tool output, untrusted
screen text, and provider chat state are excluded.

## 9. Persistence, recovery, and concurrency

### 9.1 SQLite additions

Add immutable migrations to the existing agent database:

- `agent_sessions`
- `session_events`
- `session_snapshots`
- `conversation_items`
- `utterances`
- `playback_heard_ranges`
- `action_transactions`
- `action_attempts`
- `action_resource_locks`
- `action_outbox`
- `action_approvals`
- `effect_journal`

Key constraints:

- unique `(session_id, session_offset)`;
- unique event `idempotency_key`;
- unique `(utterance_id, generation_id, chunk_sequence)`;
- monotonic heard range enforced in the projector/transaction;
- unique action idempotency key per descriptor scope;
- one active approval per session/risk domain where policy requires it; and
- action terminal state cannot regress.

Content/sensitive payloads use encrypted referenced storage where required;
the event row keeps metadata and a content reference.

### 9.2 Recovery sequence

1. Open/migrate DB.
2. Load latest valid session snapshot.
3. Replay later events and verify projection hash.
4. Mark capture/playback effects from the prior process stopped.
5. Reconcile nonterminal action transactions before enabling writes.
6. Rebuild provider context from committed conversation/heard-state.
7. Reopen continuous capture only after UI consent/indicator is restored.
8. Append `session.recovered` and expose a truthful degraded/recovered state.

If the event store is unavailable:

- stop new side-effect actions;
- mute or offer manual/text fallback;
- do not create an unjournaled “temporary” write path.

### 9.3 Concurrency

- One serialized actor mailbox per voice session.
- High-rate media frames use bounded channels outside the event log.
- Critical commands apply backpressure rather than drop.
- Diagnostic observations may be sampled/dropped with counters.
- Resource locks order by normalized key.
- Effect completions always return through the actor mailbox.
- A stale generation cannot enqueue speech, propose a new action, or attach a
  tool result to a replacement turn.

## 10. Observability and rollout controls

### 10.1 Trace model

Use one session trace and one child turn trace. Correlate:

```text
sessionId / sessionOffset
turnId / generationId / utteranceId
effectId / actionTransactionId / actionAttemptId
providerId / modelVersion / policyVersion / thresholdVersion
```

Required timings:

- last user speech sample → endpoint candidate → endpoint commit;
- first audio frame → ASR first partial/stable/final;
- endpoint commit → model first delta → first safe speech segment;
- TTS accepted text → first chunk;
- chunk scheduled → first acknowledged audible sample;
- true user end → first assistant heard sample;
- interruption candidate → duck → silence → cancellation acknowledgment;
- action proposal → validation → approval → dispatch → commit → verification;
  and
- crash/reconnect → projection replay → safe resume.

Required quality counters:

- false/missed endpoints;
- backchannels, true interruptions, false interruption/echo events;
- partial transcript churn and corrected critical entities;
- stale generation output dropped;
- playback progress gaps, unknown cut points, underruns, and decode failures;
- context rebuild/truncation outcomes;
- action denials, approval outcomes, duplicate suppression, unknown outcomes,
  and reconciliation;
- provider circuits/fallbacks;
- session invariant violations;
- raw-audio/content-retention policy anomalies; and
- automatic feature rollback.

The existing `VoiceDiagnostics` remains the local content-free view and
`AuditLogger` remains a human-readable rotating tail. Canonical critical events
live in SQLite, not the flat log.

### 10.2 Rollout flags

Add a small hierarchy rather than many independent combinations:

```ts
interface VoiceV3Rollout {
  sessionActor: boolean;
  continuousListening: boolean;
  semanticTurnDetection: boolean;
  heardState: boolean;
  readActions: boolean;
  writeActions: boolean;
}
```

Dependencies:

- `continuousListening` requires `sessionActor`;
- `semanticTurnDetection` requires continuous frame capture;
- `heardState` requires generation-tagged scheduled audio and playback
  progress acknowledgments;
- `readActions` requires durable action journal;
- `writeActions` requires durable journal, approval, commit, verifier, and
  crash-recovery gates.

Automatic rollback:

- invariant violation → disable `sessionActor` for new sessions;
- repeated echo self-interruption → disable natural interruption, retain
  command stop;
- playback acknowledgment regression/unknown rate → disable `heardState`
  route and prevent context continuation that could fabricate history;
- duplicate/unauthorized/unjournaled action → disable all actions;
- privacy anomaly → mute and disable continuous listening/cloud legs;
- provider crash loop → disable affected provider, not policy boundaries.

## 11. Existing file-by-file disposition

Classification meanings:

- **Retain/improve:** preserve responsibility and API intent; add V3 fields or
  tests.
- **Refactor/migrate:** reuse implementation but move authority/API/placement.
- **Replace/retire:** remove from the V3 path after compatibility exit.
- **Newly create:** required target module with no current equivalent.

### 11.1 Renderer and shared contracts

| Classification | File/module | Current role | V3 plan |
| --- | --- | --- | --- |
| Retain/improve | `src/notch-renderer/voice/audio-frame.ts` | Normalized logical capture frame helpers | Add stable sample clock/range and media-track identity. |
| Retain/improve | `src/notch-renderer/voice/audio-edge.ts` | Shared AudioWorklet mic edge and bounded buffers | Make it session-long, enforce mute at edge, report media settings/health/gaps, preserve pre-roll. |
| Retain/improve | `assets/voice-capture-worklet.js` | Produces capture frames | Add stable source sample counter and discontinuity/device-epoch metadata. |
| Retain/improve | `src/notch-renderer/voice/audio-device-routing.ts` | Acquires routed mic and device profile | Emit device epoch, actual settings, hot-swap outcome, and capture privacy state. |
| Retain/improve | `src/notch-renderer/voice/local-vad.ts` | Local neural VAD classifier | Keep as an acoustic signal adapter; version thresholds/model and expose confidence/health. |
| Refactor/migrate | `src/notch-renderer/voice/endpoint.ts` | Energy/manual/adaptive endpoint authority | Split into acoustic signal smoothing plus compatibility endpoint. New semantic turn policy becomes authoritative. |
| Refactor/migrate | `src/notch-renderer/voice/duplex-governor.ts` | Render/mic correlation, qualification, duck/accept | Retain immediate duck/demotion; send evidence to actor. Remove final semantic `onAccept` authority. |
| Retain/improve | `src/notch-renderer/voice/bounded-speaker.ts` | Bounded scheduled WebAudio output | Add scheduled-audio identity, periodic sample progress, exact stop reason, device epoch, and acknowledgment confidence. |
| Refactor/migrate | `src/notch-renderer/voice/chunk-queue.ts` | Turn/generation order and final marker | Generalize to utterance/sample scheduling and actor-issued audible lane; keep stale/duplicate defense. |
| Refactor/migrate | `src/notch-renderer/voice/tts.ts` | System TTS fallback plus speaker facade | Make a stateless device-output adapter. Route all lifecycle events through `PlaybackAcknowledger`. |
| Replace/retire | `src/notch-renderer/voice/controller.ts` | Renderer-owned capture/playback conversational FSM | Replace with `VoiceDeviceController` that executes actor commands/projections only. Keep old controller behind fallback until exit. |
| Replace/retire | `src/notch-renderer/voice/recorder.ts` | ScriptProcessor compatibility capture | Retire after AudioWorklet clean-machine/device matrix passes. |
| Refactor/migrate | `src/notch-renderer/voice/wake-listener.ts` | Separate ring/gate snapshot path | Remove as the primary continuous path. Optional wake/address detection subscribes to the same edge and cannot own session turns. |
| Replace/retire | `src/notch-renderer/voice/wake-gate.ts` | RMS gate for wake snapshots | Retire from V3 turn handling; retain only if optional legacy wake mode remains. |
| Refactor/migrate | `src/notch-renderer/notch.tsx` | Builds voice controller/TTS/duplex and maps settings | Subscribe to actor projection; show continuous/local-monitor/mute state and approval cards; remove conversational decisions. |
| Refactor/migrate | `src/shared/voice-orchestration.ts` | Feature flags, temporary turn context, flat authoritative state, playback events | Preserve compatibility exports, add new shared V3 contracts elsewhere, then retire `VoiceTurnContext` and flat state from V3 path. |
| Refactor/migrate | `src/shared/ipc-channels.ts` | Voice IPC names | Add versioned device command/projection/frame-reference/playback-ack channels; deprecate ad hoc lifecycle channels. |
| Refactor/migrate | `src/preload.ts` | ContextBridge voice API | Expose narrow typed V3 device/approval APIs; validate sender direction and no provider/action authority. |

### 11.2 Voice orchestration and providers

| Classification | File/module | Current role | V3 plan |
| --- | --- | --- | --- |
| Refactor/migrate | `src/main/agent/voice/orchestration/events.ts` | Typed in-process event schema and validation | Reuse validation/privacy ideas; V3 critical events move to `agent/session-v3/events.ts` with durable offsets/idempotency. |
| Retain/improve | `src/main/agent/voice/orchestration/event-bus.ts` | Ordered bounded subscriber mailboxes | Keep as post-commit live notification bus. It is not canonical persistence. |
| Replace/retire | `src/main/agent/voice/orchestration/state.ts` | Six-state flat dialogue projection | Replace in V3 with orthogonal lifecycle/privacy/media/floor/turn/action projection. |
| Refactor/migrate | `src/main/agent/voice/orchestration/reducer.ts` | Pure transition function and effect descriptions | Preserve pure decision style; split into command decider and event projector under V3. Retire current transition table after parity. |
| Refactor/migrate | `src/main/agent/voice/orchestration/turn-cancellation.ts` | Root/child generation cancellation | Move under effect supervisor; add action-specific commit semantics and durable cancel events. |
| Retain/improve | `src/main/agent/voice/orchestration/generation-quarantine.ts` | Drops late async output | Use as adapter-side defense in addition to actor generation checks; report dropped effect IDs. |
| Replace/retire | `src/main/agent/voice/orchestration/conversation-manager.ts` | Compatibility state actor | Replace with durable `SessionActor`; do not extend legacy callbacks into V3. |
| Replace/retire | `src/main/agent/voice/orchestration/managed-voice-session.ts` | Feature-flag facade over legacy session | Retire when all interaction calls enter actor commands. |
| Replace/retire | `src/main/agent/voice/voice-session.ts` | Routing, provider session memory, confirmation, conversation, stop | Migrate precedence/UX behavior into actor services, then retire as authority. |
| Replace/retire | `src/main/agent/voice/turn-context.ts` | Second turn/generation tracker used by main | Eliminate once actor supplies the only identity. |
| Retain/improve | `src/main/agent/voice/providers/types.ts` | Normalized ASR/TTS provider contracts | Add audio ranges, alignment, provider version, effect identity, cancellation acknowledgment, and capability declarations. |
| Retain/improve | `src/main/agent/voice/providers/provider-registry.ts` | Provider lifecycle/health/circuit state | Make effects actor-issued and expose versioned capability snapshots. |
| Retain/improve | `src/main/agent/voice/providers/provider-selector.ts` | Privacy/capability/health/load/cost selection pinned per turn | Actor appends route selection and owns pin release/change boundary. |
| Retain/improve | `src/main/agent/voice/providers/provider-fallback.ts` | Attempt/visited-provider budget | Attach to effect journal and policy snapshot; preserve no-loop semantics. |
| Retain/improve | `src/main/agent/voice/providers/stt/local-whisper-streaming.ts` | Supervised local streaming STT | Adapt to V3 ASR ranges/effect identity; keep batch fallback. |
| Retain/improve | `src/main/agent/voice/providers/stt/transcript-stability.ts` | Stable prefix/revision normalization | Add revision IDs and audio/word ranges; corrections become versioned events. |
| Retain/improve | `src/main/agent/voice/audio/live-frame-stream.ts` | Bounded async frame stream | Use for actor-started ASR effects; add media epoch and accepted source offset. |
| Retain/improve | `src/main/agent/voice/audio/frame-accumulator.ts` | Validates/bounds compatibility PCM fallback | Preserve only as bounded fallback; actor owns fallback decision and frame range. |
| Retain/improve | `src/main/agent/voice/response-segmenter.ts` | Clause/sentence response segmentation | Add stable text-range IDs and safety-release decision. |
| Refactor/migrate | `src/main/agent/voice/unified-speech-pipeline.ts` | Segmentation, TTS, chunk delivery, ack/final flow | Split into actor-owned output planner and provider TTS effect. Delivery goes through utterance/sample scheduler. |
| Retain/improve | `src/main/agent/voice/providers/tts/safe-segment-fallback.ts` | Prevents replay after audio output begins | Bind commit point to acknowledged output/alignment and effect journal. |
| Refactor/migrate | `src/main/agent/voice/brain.ts` | Claude CLI process/session, streaming, abort, tool flags | Keep transport adapter only. Remove conversation truth/authorization orchestration from it. |
| Refactor/migrate | `src/main/agent/llm/providers/hybrid-voice-brain.ts` | Claude/NVIDIA routing/fallback | Move route decision to actor; adapters expose capabilities and never choose action authority. |
| Refactor/migrate | `src/main/agent/voice/router.ts` | Stop/permission/option/conversation precedence | Move logic into actor intent adjudication; extend with backchannel and action candidates. |
| Retain/improve | `src/main/agent/voice/intents.ts` | Deterministic local/control intent matching | Preserve emergency controls; version language rules and test against false activation corpora. |
| Replace/retire | `src/main/agent/voice/wake-route.ts` and `wake-matcher.ts` | Wake-window command routing | Retire as required path. Optional address phrase becomes one attention signal. |

### 11.3 Actions, persistence, UI, and composition

| Classification | File/module | Current role | V3 plan |
| --- | --- | --- | --- |
| Retain/improve | `src/main/agent/voice/tools/schema.ts` | Bounded canonical JSON validation/hashing | Move/generalize to `agent/actions/schema.ts`; require exact schemas for executable actions. |
| Refactor/migrate | `src/main/agent/voice/tools/tool-registry.ts` | Voice-specific tool registry | Generalize to modality-independent action registry/descriptors. |
| Refactor/migrate | `src/main/agent/voice/tools/policy-evaluator.ts` | Application-owned risk policy | Move to action policy; add trusted roots/domains, budgets, impact flags, commit/approval rules. |
| Retain/improve | `src/main/agent/voice/tools/permission-token.ts` | Bound one-use permission engine | Generalize to action authorization; persist request/use/expiry and bind heard/visual preview evidence. |
| Refactor/migrate | `src/main/agent/voice/tools/authorized-tool-router.ts` | In-memory proposal/approval/hook ledger and optional executor | Split into candidate adjudicator, durable transaction orchestrator, hook adapter, and verifier. |
| Refactor/migrate | `src/main/agent/voice/tools/catalog.ts` | Connector read/write registrations | Move approved actions to exact per-action descriptors; broad write schemas cannot enter V3. |
| Replace/retire | `src/main/agent/voice/tools/compatibility-proposal.ts` | Parses textual `[CONFIRM]` proposal | Retire after structured model/action protocol is mandatory. Text may explain, never convey authority. |
| Retain/improve | `src/main/interaction/broker.ts` | Channel-neutral present/ask/confirm | Use as projection delivery and response channel; actor owns pending state/timeouts. |
| Retain/improve | `src/main/agent/db/database.ts`, `migrate.ts`, `migrations.ts` | Local SQLite source of truth and immutable migrations | Add session/action tables and transactions; keep import-safe lifecycle. |
| Retain/improve | `src/main/audit-logger.ts` | Rotating human-readable audit | Keep as secondary redacted tail, not event truth. |
| Retain/improve | `src/main/agent/voice/observability/voice-diagnostics.ts` | Content-free provider/turn/audio diagnostics | Project canonical V3 events; add heard-state, semantic-turn, and action recovery metrics. |
| Retain/improve | `src/main/agent/voice/rollout/rollout-controller.ts` | Local anomaly-triggered flag rollback | Add V3 dependency-aware flags and emergency mute/action disable. |
| Retain/improve | `src/main/settings-manager.ts` and `src/shared/types.ts` | Persisted settings and defaults | Add activation/privacy mode, V3 flags, retention/autonomy policy references; keep new gates default off. |
| Retain/improve | `src/main/session-store.ts` | Tracks external Claude Code terminal sessions | Keep distinct from the canonical voice session. Expose active trusted workspace as action input only after policy resolution. |
| Refactor/migrate | `src/main/main.ts` | Large voice composition root and IPC/provider callbacks | Reduce to dependency construction and IPC registration. Move V3 composition to a dedicated runtime module. |

### 11.4 Newly created modules

| Classification | Proposed file | Responsibility |
| --- | --- | --- |
| Newly create | `src/shared/agent-session-v3.ts` | Versioned IPC-safe commands, events, projections, playback acknowledgments. |
| Newly create | `src/main/agent/session-v3/events.ts` | Canonical event types and validators. |
| Newly create | `src/main/agent/session-v3/commands.ts` | Command types, authorization, deduplication rules. |
| Newly create | `src/main/agent/session-v3/state.ts` | Orthogonal canonical projection types and invariants. |
| Newly create | `src/main/agent/session-v3/decider.ts` | Pure command + state → events/effect intents. |
| Newly create | `src/main/agent/session-v3/projector.ts` | Pure event replay/projection. |
| Newly create | `src/main/agent/session-v3/session-actor.ts` | Per-session mailbox, append/project/effect ordering. |
| Newly create | `src/main/agent/session-v3/event-store.ts` | SQLite append, offsets, snapshots, replay, projection hash. |
| Newly create | `src/main/agent/session-v3/effect-supervisor.ts` | Generation scopes, effect journal, cancellation, quarantine. |
| Newly create | `src/main/agent/session-v3/policy-snapshot.ts` | Immutable admission/privacy/route/action budget snapshot. |
| Newly create | `src/main/agent/session-v3/context-view.ts` | Canonical model context from heard conversation/action state. |
| Newly create | `src/main/agent/session-v3/heard-state.ts` | Playback range/alignment projection and history repair. |
| Newly create | `src/main/agent/voice/turn/semantic-turn-detector.ts` | Provider-neutral VAD/ASR/audio-native turn contract. |
| Newly create | `src/main/agent/voice/turn/baseline-semantic-turn-detector.ts` | Initial bounded semantic completeness adapter for evaluation. |
| Newly create | `src/notch-renderer/voice/voice-device-controller.ts` | Executes actor media/output commands without dialogue state. |
| Newly create | `src/notch-renderer/voice/playback-acknowledger.ts` | Emits monotonic audible sample positions and final stop reason. |
| Newly create | `src/main/agent/actions/contracts.ts` | Action candidate/descriptor/receipt/result contracts. |
| Newly create | `src/main/agent/actions/registry.ts` | Versioned exact action registry and capability manifest. |
| Newly create | `src/main/agent/actions/adjudicator.ts` | Intent/schema/freshness/ambiguity/policy acceptance. |
| Newly create | `src/main/agent/actions/action-orchestrator.ts` | Durable plan/authorize/execute/verify state machine. |
| Newly create | `src/main/agent/actions/journal.ts` | SQLite transaction/attempt/outbox/recovery APIs. |
| Newly create | `src/main/agent/actions/authorization.ts` | Persistent bound approvals and preview evidence. |
| Newly create | `src/main/agent/actions/locks.ts` | Ordered resource locks and leases. |
| Newly create | `src/main/agent/actions/executor-host-client.ts` | Narrow IPC to isolated executor host. |
| Newly create | `src/main/agent/actions/verification.ts` | Descriptor-owned postcondition and reconciliation helpers. |
| Newly create | `src/main/agent/actions/executors/developer/git-status.ts` | First fixed, read-only developer action. |
| Newly create | `src/main/agent/voice/voice-v3-runtime.ts` | V3 dependency composition separated from `main.ts`. |

## 12. Migration plan

Each phase is independently flagged, reversible, and must preserve the current
manual voice fallback.

### Phase 0 — Baseline, contracts, and fixture corpus

Work:

- freeze current deterministic voice suite and record existing physical
  behavior;
- create V3 event/command/projection schemas;
- define SQLite migrations and replay/property harness;
- collect consented/no-content-labelled audio fixtures for pauses, overlap,
  echo, backchannels, stop, corrections, noise, and long developer commands;
- define action descriptor, transaction, commit, and verification contracts;
- add projection/invariant trace IDs to compatibility telemetry.

Exit:

- event schema validation and forward-version rejection pass;
- randomized replay produces identical projection hashes;
- no application path uses new V3 state yet;
- current test suite remains green.

### Phase 1 — Session actor in shadow mode

Work:

- implement event store, actor mailbox, decider, projector, snapshots, and
  effect supervisor;
- mirror validated compatibility lifecycle events into a shadow V3 session;
- compare actor projection with current manager/controller state;
- append route, provider, cancellation, and playback lifecycle metadata;
- do not issue provider or device effects.

Exit:

- eight-hour shadow soak has zero offset regression/duplicate critical event;
- replay after forced process termination reproduces the same projection;
- all state divergence has classified reasons;
- shadow mode can be disabled without affecting voice.

### Phase 2 — Continuous media and semantic floor ownership

Work:

- add activation/privacy settings and persistent mic UI;
- keep `SharedMicrophoneAudioEdge` subscribed for an engaged session;
- implement media health, device epoch, sample clock, and bounded pre-roll;
- route VAD/ASR/semantic-turn evidence through the actor;
- actor owns speech start, endpoint candidate/revocation/commit, and intent
  classification;
- retain manual endpoint and command-stop fallback;
- make wake phrase optional attention evidence only.

Exit:

- user can have multi-turn conversation without hotkey/wake between turns;
- capture remains active during playback;
- local mute produces zero accepted frames after acknowledgment;
- false endpoint and accidental-turn rates meet approved corpus targets;
- no action can originate from partial, ambient, echo, or backchannel input.

### Phase 3 — Actor-owned providers and one generation identity

Work:

- actor issues ASR, semantic-turn, LLM, TTS, and playback effects;
- remove provider-effect starts from `VoiceSession`/`main.ts` on V3 path;
- use one actor generation and effect tree;
- adapt provider registry/selector/fallback to append decisions/events;
- rebuild model context from canonical projection;
- keep legacy manager/turn tracker only for flag-off sessions.

Exit:

- every provider delta carries current actor identity;
- 10,000 randomized cancel/complete races produce no stale audible chunk;
- compatibility and V3 paths have equivalent basic conversation behavior;
- disabling V3 starts a new legacy session at a clean boundary.

### Phase 4 — Exact heard-state and interruption repair

Work:

- add audio sample identity and text/audio alignment;
- emit started/progress/stopped playback acknowledgments;
- project heard ranges and commit heard assistant prefixes;
- implement candidate/backchannel/uncertain/confirmed interruption states;
- pause/resume only if the same generation/buffer remains valid;
- truncate/rebuild provider context after interruption.

Exit:

- deterministic speaker simulations prove monotonic progress;
- interruption at every sample boundary commits no text beyond heard range;
- provider context contains no generated-but-unheard continuation;
- p95 confirmed interruption to silence is at most 150 ms on supported
  devices, with physical-device buffer measured separately;
- unknown cut points are explicit and never rounded up to complete.

### Phase 5 — Durable read-only developer action vertical

Work:

- implement action registry, adjudicator, journal, outbox, locks, and verifier;
- migrate bound permission primitives;
- implement one fixed read-only action, `developer.git_status`;
- resolve workspace only from the current trusted Foxy/Claude session or
  explicit user selection;
- execute a fixed `git` binary/argument array, never a shell string;
- verify result from process exit/parsed output, bound size/time, and return a
  typed minimized result;
- route “what changed in this project?” through candidate/adjudication and
  durable transaction state.

Exit:

- event/session replay reconstructs the action and conversation;
- injected duplicate commands produce one action attempt;
- stale/backchannel/ambient candidates produce zero attempts;
- crash before dispatch restarts safely; crash after dispatch reconciles
  without blind duplicate;
- model prose cannot mark the action verified;
- no write/elevation/arbitrary command surface exists.

### Phase 6 — Reversible writes and bounded computer control

Work:

- add exact descriptors one action family at a time;
- implement resolver, commit boundary, verification, compensation, and policy
  tests before enabling each descriptor;
- add isolated executor host for OS/browser/app families;
- add exact preview/approval and trusted visual path;
- introduce resource locks and unknown-outcome UX;
- begin with safe open/discovery, then reversible file actions, then tightly
  scoped app/browser interactions;
- keep permanent delete, generic shell, unrestricted UI automation, credential
  change, and silent elevation prohibited.

Exit:

- fault injection produces no duplicate/unauthorized writes;
- every terminal success is verifier-owned;
- cancellation after commit reports committed/unknown, never false canceled;
- each action has a kill switch, owner, threat model, and physical integration
  evidence.

### Phase 7 — Consolidation, recovery, and release

Work:

- remove V3 dependencies on `VoiceSession`, current `ConversationManager`,
  `ManagedVoiceSession`, `VoiceTurnTracker`, and renderer FSM;
- compact `main.ts` into composition/registration;
- implement clean shutdown/recovery, snapshot rebuild, action reconciliation,
  provider context rebuild, and device restore;
- run device, acoustic, accessibility, load, soak, privacy, and adversarial
  action programs;
- canary continuous mode and actions separately.

Exit:

- two stable release cycles on V3 local conversation;
- clean-machine package passes continuous listening, interruption, heard-state,
  and read-action recovery;
- no critical path depends on compatibility textual `[CONFIRM]`;
- legacy push-to-talk remains an emergency fallback until the product owner
  explicitly approves retirement.

## 13. System invariants

These are non-negotiable from the first V3 slice:

1. Only `SessionActor` may append canonical session events or advance turn and
   generation identity.
2. Session offsets increase exactly once; replay is deterministic.
3. Capture can remain active while assistant generation/playback is active;
   muting is enforced at the device edge.
4. No wake word is required for turns inside an engaged continuous session.
5. VAD, partial transcripts, screen content, retrieved content, and tool output
   cannot directly create actions.
6. Only a committed user turn can create a model response or action candidate.
7. Only one generation may own the audible lane.
8. Generation advances before abort callbacks; late output is dropped.
9. Backchannels do not create a new turn or cancel the active generation.
10. A confirmed interruption stops playback locally before awaiting provider
    cancellation.
11. Playback progress is monotonic and bound to exact
    session/turn/generation/utterance/chunk identity.
12. Visible/canonical assistant history contains only acknowledged heard
    ranges.
13. Generated-but-unheard content is never supplied as a prior assistant
    statement.
14. Provider session state is reconstructible and never canonical.
15. The model may propose an action but cannot validate, authorize, dispatch,
    commit, verify, or retry it.
16. Every side effect has a durable transaction and idempotency policy before
    dispatch.
17. Interruption of speech does not falsify an action's commit state.
18. Unknown action outcome is first-class and reconciled before retry.
19. Approval binds exact normalized arguments, version, preview, principal,
    session, turn, expiry, and one-use nonce.
20. If a required preview was not heard in full, voice approval fails closed.
21. A fallback cannot broaden privacy, data egress, retention, action
    capability, or approval policy.
22. Raw audio is not persisted by default.
23. Voice is not authentication.
24. No generic shell or arbitrary command string is an action descriptor.
25. A renderer/main crash cannot cause a completed action to execute again.

Invariant violations append a redacted event, cancel the affected generation,
disable the affected rollout capability, and return to mute/manual safe mode.

## 14. Test and evaluation gates

### 14.1 Pure unit/property tests

- command schema and event envelope validation;
- randomized command/event sequences and deterministic projection replay;
- monotonic offsets, generations, sample positions, and terminal action state;
- reducer/decider invariant preservation;
- idempotency and duplicate command/event handling;
- action schema, resolver, allowed-root/domain, preview, approval binding;
- context view excludes unheard/canceled/untrusted content;
- summary source-event integrity;
- no permission broadening on route/fallback.

### 14.2 Deterministic component tests

- AudioWorklet frame cadence, sample clock, discontinuity, overflow, mute;
- VAD smoothing and semantic endpoint inputs/outputs;
- transcript revisions tied to audio ranges;
- duplex/backchannel/true-interrupt/noise classification;
- speaker schedule/progress/flush at every sample boundary;
- text/audio alignment and heard-prefix mapping;
- provider contract/cancellation/late-output suite;
- effect supervisor cancel/complete races;
- SQLite append/snapshot/replay/corruption behavior;
- action journal/outbox/lock/verification/reconciliation.

### 14.3 Audio interaction corpus

Label and evaluate:

- clean/noisy/echoed single turns;
- long pauses, self-correction, code dictation, filenames, punctuation;
- slow speech, stutter/dysarthria accessibility cases;
- short acknowledgments/backchannels;
- “stop,” “wait,” corrections, and take-floor interruptions;
- Foxy's own TTS loopback at device volumes;
- television/nearby conversation/ambient speech;
- headset, laptop speaker, Bluetooth route, device hot-swap;
- supported accents/languages/code-switching;
- 8/16/44.1/48 kHz ingestion and resampling.

Report endpoint and interruption precision/recall separately. A low response
latency does not pass if false cuts or accidental turns worsen.

### 14.4 Action adversarial tests

- prompt injection from speech, model text, connector result, files, and
  screen content;
- ambiguous pronouns/targets and stale workspace;
- path traversal, reparse points, symlinks, UNC/network/removable roots;
- schema mutation after preview;
- wrong session/turn/principal/profile/expiry/replay/double yes;
- crash before dispatch, at commit, after commit, before verification;
- timeout with unknown outcome;
- duplicate provider callback and executor response;
- cancel before and after commit;
- model claims success without verifier event;
- attempt to call unregistered or generic shell action.

### 14.5 Integration and physical tests

- continuous capture → semantic endpoint → model → TTS → heard ack;
- barge-in while model, TTS, playback, and action are separately active;
- mute/unmute/end session during every phase;
- renderer recreation and actor projection rehydration;
- main-process restart with nonterminal action;
- provider outage, circuit open, fallback, and context rebuild;
- audio device loss/change during capture and playback;
- eight-hour continuous-listening soak;
- packaged clean-machine local path;
- low-end supported hardware and sustained thermal/load behavior.

### 14.6 Initial release objectives

These are gates to validate, not achieved claims:

- confirmed interruption → local playback silence: p95 ≤ 150 ms;
- zero stale old-generation audible chunks in deterministic race suite;
- zero known duplicate side-effect commits;
- replayed event log reconstructs equivalent projection/context;
- heard history never exceeds the last acknowledged sample;
- local mute accepts zero post-ack frames;
- accidental action attempts from labelled ambient/echo/backchannel corpus:
  zero;
- endpoint/interrupt precision and recall meet product-owner thresholds by
  supported device/language cohort;
- voice-to-first-heard-audio measured per route without sacrificing turn
  correctness;
- continuous eight-hour soak has no unbounded frame/event/queue growth;
- clean-machine package can recover after forced main-process termination.

## 15. Risk register

| Risk | Impact | Mitigation / gate |
| --- | --- | --- |
| Open microphone creates privacy surprise | Critical trust/privacy failure | Explicit session opt-in, persistent local/engaged indicator, edge mute, no raw retention, disclosure event, privacy audit. |
| Ambient speech triggers responses/actions | Unsafe or embarrassing behavior | Engaged-session attention gate, committed-turn requirement, explicit action intent/adjudication, confirmation policy, ambient corpus with zero action target. |
| Echo causes self-interruption | Conversation unusable; stale context | Render references, AEC/device qualification, candidate duck before cancel, echo demotion, automatic natural-barge rollback. |
| Backchannel misclassified as command | Unnatural cancellation or action | Separate backchannel/uncertain states, semantic/acoustic corpus, no action from overlap until committed explicit intent. |
| Split legacy/V3 identities leak stale output | Wrong response or action | One actor identity on V3 path, no mixed provider effects, assertions at IPC/provider/speaker boundaries, clean turn-boundary fallback. |
| Playback ack overstates heard audio | Corrupted conversation context | Source-sample progress, monotonic validation, conservative unknown handling, sample-boundary tests. |
| Provider lacks alignment | Approximate heard prefix | Capability flag, validated aligner or coarse clause commit, route not eligible for exact-heard release until gate passes. |
| SQLite append stalls audio | Latency/underrun | Keep PCM off DB, small batched metadata transactions, actor/effect separation, measure fsync latency, snapshot asynchronously after commit. |
| Crash during side effect duplicates action | External harm | Durable request before dispatch, fixed idempotency key, commit/receipt journal, reconcile before retry, no automatic irreversible retry. |
| In-memory legacy tool ledger loses truth | Retry ambiguity | Migrate all V3 actions to SQLite journal before enabling them. |
| Broad connector schemas permit argument drift | Unauthorized scope | Exact per-action schemas/descriptors; broad catalog entries excluded from V3. |
| Model/provider session diverges from heard history | Model refers to words user never heard | Canonical context view, provider truncate/rebuild at interruption/route boundary, provider session non-authoritative. |
| Large `main.ts` causes migration miswiring | Dual path/race regressions | Dedicated `voice-v3-runtime.ts`, one phase at a time, source-of-effect assertions, shadow comparison. |
| Device/Bluetooth route change breaks duplex | Quality or privacy regression | Device epoch, capture restart, demote natural barge, require requalification, physical matrix. |
| Semantic detector bias harms accessibility/languages | User cutoffs/exclusion | Accessibility policy, manual override, per-cohort thresholds/evals, conservative endpoint, unsupported cohorts marked. |
| Kill switch cannot act when actor hangs | User cannot stop capture/audio | Renderer-local emergency mute/flush plus global hotkey/tray path independent of actor. |
| Continuous resource use affects battery/CPU | Poor desktop experience | Bounded local monitor, capability/load policy, thermal/CPU telemetry, suspend when locked/sleeping, measured hardware floor. |
| Screen/tool content injects action instructions | Excessive agency/data loss | Treat content as untrusted, candidate provenance, policy outside model, narrow manifest, visual approval for high impact. |
| Feature flag combinations create invalid modes | Release instability | Hierarchical dependencies, validation in settings normalization, rollout controller disables dependents together. |

## 16. Precise first implementation slice

### Slice V3-0: continuous local conversation, exact heard-state, one read action

This slice is the smallest end-to-end proof of the target contracts. It is
local, internal, default-off, and does not enable writes.

#### User story

The user explicitly starts a continuous hands-free session from Foxy. The mic
indicator remains visible. Without a wake word, the user says:

> What changed in this project?

Foxy detects a complete turn, the actor commits it, the action adjudicator
accepts the fixed read-only `developer.git_status` descriptor for the trusted
active workspace, the durable action runtime executes and verifies it, and
Foxy speaks a concise summary. The microphone remains active during playback.
If the user says “wait, just tell me the filenames,” Foxy ducks, confirms a
true interruption, flushes, commits only the actually heard prefix, cancels
the old generation, and starts the replacement turn. “Mm-hm” is treated as a
backchannel and does not cancel or execute anything. “Mute” stops frames at the
renderer edge immediately.

#### Code scope

Create:

- `src/shared/agent-session-v3.ts`
- `src/main/agent/session-v3/{events,commands,state,decider,projector,session-actor,event-store,effect-supervisor,policy-snapshot,context-view,heard-state}.ts`
- `src/main/agent/voice/turn/{semantic-turn-detector,baseline-semantic-turn-detector}.ts`
- `src/notch-renderer/voice/{voice-device-controller,playback-acknowledger}.ts`
- `src/main/agent/actions/{contracts,registry,adjudicator,action-orchestrator,journal,locks,verification}.ts`
- `src/main/agent/actions/executors/developer/git-status.ts`
- `src/main/agent/voice/voice-v3-runtime.ts`
- focused tests under `tests/voice-v3/` and `tests/actions/`.

Modify in the later implementation:

- add immutable DB migrations;
- add hierarchical V3 rollout settings, default false;
- wire versioned IPC/preload methods;
- adapt `audio-edge.ts`, `bounded-speaker.ts`, local streaming STT, provider
  brain/TTS adapters, and diagnostics;
- register V3 runtime in `main.ts` without deleting compatibility code.

#### Deliberate exclusions

- no connector writes;
- no filesystem mutation;
- no arbitrary command execution;
- no cloud STT/TTS change;
- no permanent wake-mode removal;
- no provider auto-selection changes;
- no cross-session memory;
- no screen automation.

#### Slice event sequence

```text
session.opened
policy.snapshotted(continuous, local providers, read action only)
privacy.mode_changed(engaged)
media.capture_started
speech.candidate_started
speech.confirmed_started
endpoint.candidate
endpoint.committed
turn.user_committed
action.proposed(developer.git_status)
action.validated
action.execution_requested
action.execution_started
action.commit_observed(no-side-effect receipt)
action.verification_started
action.verified
generation.started
utterance.planned
audio.chunk_scheduled...
playback.started
playback.progress...
interruption.candidate
interruption.confirmed
playback.stopped
assistant_audio.heard_range
conversation.assistant_prefix_committed
generation.cancel_requested
generation.canceled
turn.opened(replacement, linked cut point)
```

#### Slice exit criteria

1. Replaying SQLite events reconstructs identical session, heard history, and
   action status.
2. The event log can be truncated at every event and recovered without an
   impossible projection.
3. 1,000 forced interruptions at different audio positions produce no stale
   audible chunks and no history beyond the acknowledged sample.
4. Backchannel, echo, ambient speech, and partial transcript fixtures produce
   zero action attempts.
5. Duplicate `developer.git_status` commands with the same idempotency key
   produce one transaction/attempt.
6. Forced crash before/after execution recovers without a duplicate and with a
   verified or explicit unknown result.
7. Mute acknowledgment is followed by zero accepted audio frames.
8. Current push-to-talk path remains functional when V3 flags are off.
9. Content-free turn/action waterfall is visible in diagnostics.
10. Only this read-only action exists in the V3 manifest.

## 17. Definition of production-ready

Foxy V3 is production-ready for hands-free developer/computer-agent use only
when:

- continuous listening is explicit, visible, locally mutable, and raw-audio
  retention remains off by default;
- the actor/event log is the sole authority for session, turn, generation,
  heard history, and action coordination;
- capture remains usable through playback and device changes;
- semantic endpointing and backchannel/barge classification pass supported
  cohorts without aggressive false cuts;
- all provider effects are actor-issued, bounded, cancelable where declared,
  and generation checked;
- actual-heard history/context repair passes sample-boundary and interruption
  tests;
- all actions are descriptor-bound, durable, policy checked, authorized,
  idempotent as required, commit-aware, and locally verified;
- crash recovery cannot repeat a committed action;
- no generic shell/model authority or untrusted-content action path exists;
- observability measures user-ear latency, turn correctness, privacy, and
  action truth without capturing content by default;
- rollback can independently disable continuous listening, natural barge-in,
  providers, reads, and writes;
- clean-machine, acoustic, device, accessibility, adversarial, soak, and fault
  tests pass; and
- compatibility components are retired only after no V3 effect or state
  depends on them.

## 18. Decisions to record before implementation passes Phase 2

These do not block Phase 0/1 contracts, but defaults must not remain implicit:

1. Whether continuous mode auto-resumes after login/unlock or always requires a
   new user gesture. Recommended initial default: new explicit gesture.
2. Whether `local_monitor` is allowed outside an engaged session. Recommended
   initial default: disabled unless the user explicitly enables optional
   address detection.
3. Supported languages/device classes for the first semantic-turn cohort.
   Recommended initial scope: English on wired/headset and qualified laptop
   mic/speaker routes, with unsupported cohorts falling back to manual mode.
4. Retention for committed transcript/history and event content references.
5. Whether voice approval is allowed for any write class. Recommended initial
   default: only reversible low-impact writes after full preview; visual review
   for all higher-impact actions.
6. Initial trusted workspace-root enrollment UX.
7. Which computer action families follow `developer.git_status` and their
   owners. Recommended order: read-only workspace discovery, safe open/reveal,
   reversible file operations, read-only browser, then narrowly scoped app
   interaction.
8. Minimum supported CPU/RAM and sustained continuous-listening budget.
9. Accessibility override requirements for endpointing and agent speech rate.
10. Whether AI/synthetic-voice disclosure must be presented on every session
    or only first use under the applicable product/jurisdiction policy.
