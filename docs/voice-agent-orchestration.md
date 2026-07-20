# Foxy Voice Agent Orchestration

**Status:** Implemented production reference; automated release gate passed, physical/canary validation pending<br>
**Date:** 2026-07-16<br>
**Scope:** Windows Electron voice experience with continuous, low-latency, interruption-friendly conversation similar in feel to ChatGPT Voice<br>
**Approach:** Evolve Foxy's shipped voice stack behind adapters and feature flags; do not replace working components all at once<br>
**Implementation plan:** [`voice-agent-implementation-plan.md`](voice-agent-implementation-plan.md)

## 1. Executive summary

Foxy now implements the production orchestration described here behind independent
feature flags: shared AudioWorklet capture, adaptive local VAD/endpointing,
streaming STT with bounded fallback, authoritative conversation state and
generation cancellation, hybrid STT/TTS providers, bounded speech playback,
structured tool authorization, full-duplex qualification, content-free
diagnostics, and automatic rollback. The current release-candidate work focuses
on physical acoustic validation and measured rollout rather than another
architecture rewrite.

The target architecture has one authoritative `ConversationManager` in the Electron main process. It owns the turn state, cancellation generation, permission context, session memory, and typed event stream. Audio capture and playback stay in the renderer, compute-heavy speech services run in long-lived workers, and all model/tool providers sit behind replaceable interfaces.

The experience should obey four invariants:

1. **The latest user intent wins.** Once a turn is interrupted, no late LLM token, tool result, TTS chunk, or audio callback from that turn may reach the speaker.
2. **Speech is local-first and bounded.** Capture, VAD, echo control, STT, and TTS use bounded queues with explicit degradation instead of unbounded buffering.
3. **Side effects are policy decisions, not prompt conventions.** The tool router, not the LLM, decides whether an action may execute and binds any approval to one exact invocation.
4. **Every turn is observable without retaining private content.** A turn has a trace, state-transition history, latency breakdown, and cancellation reason; raw audio and transcript text are excluded by default.

## 2. Existing Foxy baseline

This design is grounded in the current `foxy-connector` implementation.

| Area | Implemented today | Remaining production validation |
| --- | --- | --- |
| Microphone | Shared renderer AudioWorklet edge, mono 20 ms frames, Chromium echo/noise processing, bounded foreground and wake streams | Physical device hot-swap and clean-machine microphone matrix |
| Endpointing | Manual push-to-talk owns the floor until the second hotkey; hands-free uses adaptive noise/VAD/STT margins, 15 s dead-air cancellation, and a 60 s safety cap | Tune against labelled microphones, accents, noise, and long-form speech |
| Wake listening | Shared local wake gate supports “Hey Foxy” and “Foxy” without stealing foreground stream ownership | Measure false wakes/misses and speaker-echo behavior on representative devices |
| STT | Supervised local streaming Whisper, stable partial hints, 60 s frame bounds, 90 s cold allowance, bounded batch fallback and warm retries; opt-in OpenAI Realtime adapter | Live slow-CPU and network-loss timing matrix |
| Conversation | Main-process `ConversationManager`, reducer, typed event bus, turn generation, quarantine, and compatibility `VoiceSession` facade | Continue removing compatibility-only distributed UI state after rollout |
| LLM | Hybrid Claude CLI/NVIDIA brain; normalized streaming contract, five-model capability catalog, explicit cloud consent, deterministic routing, cancellation, safe fallback, and device-local time/date/day intents | Live NVIDIA key/model latency-quality acceptance; cloud tool and multimodal lanes remain gated |
| Tools | Application-owned registry, schemas, risk policy, invocation-bound tokens, authorization hook, idempotency, and exact-argument router behind `structuredTools` | Owner acceptance of write catalogs and destructive review UX |
| TTS | Normalized local Kokoro plus opt-in OpenAI and Google Gemini streaming adapters, safe segment fallback, cancellation, catalog cache, and unified speech pipeline | Physical voice quality, live Gemini preview stability, and cloud region/terms acceptance |
| Speaker | Bounded sequenced playback, stale-generation rejection, immediate flush, underrun/duplex diagnostics | Acoustic render-reference/ERLE validation across speaker layouts |
| Barge-in | Hotkey correction cancels thinking/speaking and immediately records the replacement; wake and qualified natural barge-in share generation cancellation | Natural arbitrary interruption remains enabled only when duplex/AEC qualification passes |
| Interaction | `InteractionBroker` plus exact, expiring, one-use tool authorization | End-to-end owner review for each sensitive/write connector |
| Tests | 82 deterministic voice harnesses, reducer property coverage, provider/fault/cancellation tests, soak checks, and five green production builds | Physical acoustic, live-provider, packaged clean-machine, and canary SLO gates |

The existing modules remain useful adapters during rollout. In particular, `VoiceBrain`, `VoiceSession`, `SpeechTurn`, `InteractionBroker`, `NativeWhisper`, and the renderer chunk queue should be wrapped before they are replaced.

## 3. Goals and non-goals

### 3.1 Goals

- Natural turn-taking: wake, speak, pause, interrupt, correct, and continue without repeated button presses.
- Audible response quickly after the user finishes, while preserving factual/tool correctness.
- Safe full-duplex behavior where the acoustic environment supports it, with a conservative fallback where it does not.
- Streaming at every eligible boundary: microphone frames, STT partials, LLM deltas, TTS frames, and speaker playback.
- Local-first audio processing; no raw microphone audio leaves the machine unless the user explicitly selects a remote speech provider.
- A provider-neutral design for STT, LLM, tools, and TTS.
- Deterministic cancellation, permission enforcement, and observability.
- Incremental delivery without regressing the current push-to-talk path.

### 3.2 Non-goals

- Recreating a vendor's proprietary realtime protocol.
- Sending raw audio directly to the current Claude CLI.
- Autonomous high-impact writes without explicit approval.
- Retaining raw audio or full transcripts for analytics by default.
- Making wake-word mode mandatory; push-to-talk remains a first-class privacy mode.
- Requiring full duplex on devices where echo cancellation cannot meet quality thresholds.

## 4. Service-level objectives and latency budget

All latency is measured on supported Windows hardware after model warm-up. Cold-start metrics are reported separately.

| Signal | Target | Degraded threshold | Notes |
| --- | ---: | ---: | --- |
| Capture frame delivered | p95 ≤ 40 ms | 80 ms | 20 ms logical frames from an `AudioWorklet` |
| Speech-start detection | p95 ≤ 120 ms | 220 ms | Includes noise-floor adaptation |
| First STT partial | p50 ≤ 250 ms, p95 ≤ 500 ms | 800 ms | From first voiced frame |
| Final transcript | p95 ≤ 350 ms | 700 ms | From detected end of speech |
| First audible reply, no tool | p50 ≤ 1.2 s, p95 ≤ 2.5 s | 4 s | From end of user speech; warm system |
| First acknowledgement when slow | 600–1,200 ms | 1,500 ms | Only if no meaningful reply audio is ready |
| TTS first audio | p95 ≤ 300 ms | 600 ms | From first stable speakable clause |
| Barge-in speaker mute | p95 ≤ 100 ms | 180 ms | From accepted interruption |
| Upstream cancellation complete | p95 ≤ 300 ms | 750 ms | LLM, tool, TTS, and queued audio |
| Playback underrun | < 1% of turns | 3% | Excludes explicit interruptions |
| False endpoint cut | < 0.5% of turns | 1.5% | Measured by correction/reopen signal and test labels |
| Unauthorized tool execution | 0 | 0 | Release blocker |

### 4.1 Resource budgets

- Capture ring: 2 s wake pre-roll plus at most 60 s active speech.
- STT input queue: at most 500 ms; drop oldest non-speech frames before voiced frames.
- LLM delta queue: at most 256 text events or 64 KiB per turn.
- TTS pending text: at most 2,000 characters; apply backpressure to LLM consumption above the high-water mark.
- Speaker queue target: 250–500 ms of decoded audio, maximum 2 s.
- One foreground conversational turn per session; one optional speculative read-only tool prefetch lane.

## 5. Target architecture

```mermaid
flowchart LR
    subgraph Renderer["Electron renderer: real-time audio edge"]
        MIC["Microphone"] --> CAP["AudioWorklet capture<br/>20 ms frames"]
        CAP --> AEC["AEC / noise suppression<br/>input conditioning"]
        AEC --> VAD["VAD + endpoint detector"]
        PLAY["Speaker AudioWorklet<br/>bounded jitter buffer"] --> SPK["Speakers"]
        PLAY -.->|render reference| AEC
    end

    subgraph Main["Electron main: authoritative orchestration"]
        BUS["Typed VoiceEventBus"]
        CM["ConversationManager<br/>state reducer + turn generation"]
        PERM["Policy and permission engine"]
        TOOL["Tool router<br/>registry + idempotency"]
        OBS["Trace, metrics, audit"]
        BUS <--> CM
        CM <--> PERM
        CM <--> TOOL
        BUS --> OBS
    end

    subgraph Workers["Long-lived providers / workers"]
        STT["Streaming STT<br/>partial + stable + final"]
        LLM["Streaming LLM adapter<br/>text + structured tool calls"]
        TTS["Streaming TTS<br/>clauses to PCM frames"]
    end

    VAD ==>|PCM frames and VAD events| STT
    STT ==>|transcript events| BUS
    CM ==>|model request| LLM
    LLM ==>|deltas and tool intents| BUS
    TOOL ==>|tool results| BUS
    CM ==>|speakable text| TTS
    TTS ==>|audio frames| PLAY
    CAP -.->|interrupt evidence| BUS
    CM -.->|cancel generation| STT
    CM -.->|cancel generation| LLM
    CM -.->|cancel generation| TTS
    CM -.->|flush turn| PLAY
```

### 5.1 Process placement

- **Renderer:** microphone ownership, `AudioWorklet`, capture ring, playback queue, device-change handling, OS media permission UI, and low-latency visual state.
- **Main process:** state machine, session and turn identifiers, event sequencing, policy, tool routing, provider lifecycle, IPC validation, audit, and recovery.
- **Worker processes/threads:** streaming STT, optional neural VAD/AEC, LLM transport, and TTS inference. A worker failure must not crash Electron.
- **SQLite:** durable session metadata, consent records, tool audit, and summarized turn history. Do not store raw audio by default.

### 5.2 Provider contracts

```ts
interface StreamingStt {
  start(input: SttInput, signal: AbortSignal): AsyncIterable<SttEvent>;
}

interface StreamingLlm {
  run(input: ModelTurn, signal: AbortSignal): AsyncIterable<ModelEvent>;
}

interface ToolExecutor {
  execute(call: AuthorizedToolCall, signal: AbortSignal): Promise<ToolResult>;
}

interface StreamingTts {
  synthesize(input: SpeechPlan, signal: AbortSignal): AsyncIterable<AudioFrame>;
}
```

Adapters initially wrap the current faster-whisper worker, Claude CLI, MCP tools, and Kokoro implementation. The orchestration layer must not depend on provider-specific event shapes.

## 6. Hybrid voice provider architecture

STT and TTS are separate provider legs. Foxy may run both locally, both in the cloud, or use one local and one cloud provider. The conversation manager sees only normalized provider events and audio frames; it never contains provider-specific branching.

Local/local is the default because it minimizes data exposure, works offline after model installation, and matches Foxy's current faster-whisper plus Kokoro stack. Cloud providers are opt-in capabilities for devices that need lower compute use, languages or voices not available locally, or better measured quality. Selecting cloud TTS does not imply cloud STT, and selecting cloud STT does not imply cloud TTS.

### 6.1 Provider choices

| Leg | Local options | Cloud options | Primary trade-off |
| --- | --- | --- | --- |
| STT | Current persistent faster-whisper worker; future framed/incremental Whisper-compatible worker; optional ONNX/native streaming adapter | Vendor-neutral bidirectional streaming STT adapter over authenticated WebSocket/HTTP2 | Local privacy/offline versus cloud language coverage, lower client compute, and network dependency |
| TTS | Current Kokoro streaming adapter; Windows system speech as degraded fallback; future local ONNX voices | OpenAI streaming speech and Google Gemini 3.1 Flash TTS preview adapters returning normalized PCM | Local privacy/predictable cost versus cloud voice range and potentially faster low-end-device synthesis |

Cloud provider names and wire formats belong in provider modules and deployment configuration, not orchestration types. Every provider must pass the same contract suite before it is eligible for automatic selection or fallback.

### 6.2 Normalized capabilities

Providers advertise capabilities at startup and after reconnect:

```ts
interface VoiceProviderCapabilities {
  id: string;
  kind: "stt" | "tts";
  locality: "local" | "cloud";
  streaming: boolean;
  cancellable: boolean;
  languages: string[];
  sampleRates: number[];
  encodings: Array<"pcm_s16le" | "pcm_f32le" | "wav" | "opus">;
  partialTranscripts?: boolean;
  wordTimestamps?: boolean;
  voices?: Array<{ id: string; locale: string; styles?: string[] }>;
  supportsResume: boolean;
}
```

An adapter that cannot cancel promptly or cannot label every output with the active turn generation is batch-only and cannot serve the natural full-duplex path.

### 6.3 Configuration model

User-visible configuration is policy, not a secret container:

```ts
type ProviderPreference = "local" | "cloud" | "auto";

interface VoiceProviderSettings {
  sttPreference: ProviderPreference;
  ttsPreference: ProviderPreference;
  localSttId: string;
  localTtsId: string;
  cloudSttProfileId?: string;
  cloudTtsProfileId?: string;
  allowCloudMicrophoneAudio: boolean;
  allowCloudAssistantText: boolean;
  allowAutomaticLocalFallback: boolean;
  allowAutomaticCloudFallback: boolean; // default false
  preferredLanguage: string;
  preferredVoiceByProvider: Record<string, string>;
}
```

Defaults:

- `sttPreference = "local"`;
- `ttsPreference = "local"`;
- cloud audio and cloud text transmission are false until explicitly enabled;
- local fallback is enabled when installed and healthy;
- cloud fallback is disabled because fallback must never widen data sharing silently.

The existing `voiceTtsVoice` remains the local Kokoro selection during migration. New provider settings are additive and migrated without overwriting it. Settings exposed through preload contain provider/profile identifiers and health only—never API keys, decrypted secrets, or authorization headers.

The release-candidate local test profile enables the implemented local path but
keeps cloud transmission, structured writes, and automatic provider choice off:

```json
{
  "eventOrchestration": true,
  "audioWorkletCapture": true,
  "neuralVad": true,
  "streamingStt": true,
  "cloudStt": false,
  "unifiedSpeaker": true,
  "cloudTts": false,
  "naturalBargeIn": true,
  "structuredTools": false,
  "autoProviderSelection": false
}
```

Source defaults remain false so rollout starts fail-safe. The rollout controller
may demote a gate after state violations, late post-cancel output, echo
self-trigger, unexpected cloud transmission, or repeated provider failure. That
demotion is expected safety behavior and must be visible in diagnostics/audit;
it must never silently expand cloud or write authority.

### 6.4 Provider selection

`ProviderSelector` runs in the main process at voice startup and at each turn boundary. It evaluates, in order:

1. Hard privacy constraints and whether the relevant cloud data-flow consent is enabled.
2. Explicit `local` or `cloud` user preference.
3. Required capability: streaming, language, voice, encoding, timestamps, and cancellation.
4. Provider health, circuit-breaker state, authentication validity, and rate-limit state.
5. Device constraints: CPU load, available memory, battery/power mode, and local model readiness.
6. Recent measured latency and error rate on this device/network.
7. Cost/budget policy for metered cloud providers.

`auto` chooses the best eligible provider; it does not bypass consent. Selection is sticky for one turn. Changing providers mid-turn is permitted only through the explicit fallback rules below so transcripts and speech are not duplicated.

```mermaid
flowchart TD
    START["Start STT or TTS leg"] --> PRIV{"Privacy policy allows cloud?"}
    PRIV -- "No" --> LOCAL{"Local provider healthy and capable?"}
    PRIV -- "Yes" --> PREF{"Configured preference"}
    PREF -- "Local" --> LOCAL
    PREF -- "Cloud" --> CLOUD{"Cloud profile healthy and authenticated?"}
    PREF -- "Auto" --> SCORE["Score eligible providers<br/>capability, latency, load, cost"]
    SCORE --> CHOSEN["Pin provider for turn"]
    LOCAL -- "Yes" --> CHOSEN
    LOCAL -- "No" --> STOP["Degraded mode or explicit user choice"]
    CLOUD -- "Yes" --> CHOSEN
    CLOUD -- "No" --> FALL{"Local fallback allowed?"}
    FALL -- "Yes" --> LOCAL
    FALL -- "No" --> STOP
```

### 6.5 Streaming STT behavior

Both local and cloud STT adapters accept the same timestamped 20 ms audio frames and emit normalized `partial`, `stable`, `final`, usage, and error events.

- Audio conditioning, VAD, endpointing, wake detection, and echo/duplex decisions always remain local, even when transcription is cloud-hosted.
- Cloud audio is sent only after provider consent and, in wake mode, only after the local wake gate has accepted a candidate. Ambient pre-wake audio is never uploaded.
- Adapters own resampling/encoding required by their provider but preserve original monotonic timestamps.
- Partial transcript churn is normalized so the UI and intent pre-router do not depend on vendor revision semantics.
- A provider final is accepted once. Duplicate or late finals are dropped by turn/generation and provider-sequence checks.
- Cloud reconnect may replay only the bounded, in-memory current-turn buffer. It may not read historical audio from disk.
- Batch local Whisper remains the bounded fallback when the supervised streaming worker is unavailable, warming, cancelled, or fails during a turn.

### 6.6 Streaming TTS behavior

Both local and cloud TTS adapters receive normalized `SpeechPlan` segments and return timestamped audio frames.

- Prefer PCM frames for minimum decode complexity; compressed cloud audio is decoded in a worker before entering the speaker queue.
- The response segmenter, tone parsing, content filtering, sequence numbering, and backpressure policy are provider-independent.
- A cloud TTS request sends only the final speakable segment plus required voice/prosody metadata. It never receives hidden reasoning, tool payloads, conversation history, or API keys for other services.
- Provider audio is normalized to the speaker contract's channel count and sample rate before enqueue.
- The speaker queue acknowledges the first audible frame per segment, enabling duplicate suppression during fallback.
- Fixed acknowledgements may have pre-generated local audio so a cloud TTS cold start does not delay feedback.

#### 6.6.1 Implemented Google Gemini TTS profile

The Google adapter is an independent provider module, not a conditional branch
inside orchestration:

| Item | Production value |
| --- | --- |
| Credential profile provider ID | `google-gemini` |
| Runtime provider ID | `gemini-streaming-tts` |
| Model | `gemini-3.1-flash-tts-preview` |
| API | `v1beta/models/{model}:streamGenerateContent?alt=sse` |
| Authentication | `x-goog-api-key` header from the encrypted main-process profile |
| Request data | One speakable segment, bounded tone/pace direction, and selected prebuilt voice |
| Output contract | Incremental SSE audio decoded as mono 24 kHz 16-bit PCM frames |
| Default voice | `Kore`; the settings catalog exposes the documented prebuilt voices |

The adapter follows Google's [Gemini TTS generation contract](https://ai.google.dev/gemini-api/docs/generate-content/speech-generation)
and the exact [Gemini 3.1 Flash TTS preview model](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-tts-preview).
Because the model is preview, live credential, quota, latency, and voice-quality
checks remain rollout evidence rather than assumptions.

Setup is explicit and reversible:

1. In **Settings → Voice → Encrypted cloud profiles**, choose **Set up Google Gemini TTS**.
2. Paste a key created through Google's [Gemini API key flow](https://ai.google.dev/gemini-api/docs/api-key), create the encrypted TTS-only profile, then select **Test**. The test checks access to the exact model without synthesizing user text.
3. Select that profile under **Cloud TTS profile**, choose a Gemini voice, and enable assistant-text consent.
4. Set speech synthesis to **Cloud**, then enable the **cloud TTS preview runtime**. This also enables the required unified streaming speaker without changing STT.
5. Keep automatic local fallback enabled during preview rollout. Disabling the cloud runtime or revoking consent cancels the active request and returns subsequent speech to local policy selection.

The API key never enters generic settings, the renderer cannot read it back, and
the request URL never contains it. Barge-in aborts the fetch and SSE reader;
late frames remain generation-quarantined. An authentication, network, quota,
server, malformed SSE, unsupported audio, or empty-audio failure before the
first audible frame may fall back to local Kokoro. Once any cloud audio for a
segment is audible, Foxy does not replay that segment locally.

Gemini expressive delivery follows the runtime
[`Claude Voice Performance Rule`](claude-voice-performance-rule.md). Claude may
emit no more than two curated audio tags only when a validated Gemini cloud TTS
profile is eligible. The composition root recalculates that rule per turn, and
the synthesis boundary preserves tags only for `gemini-streaming-tts`; local,
OpenAI, visible-text, and local-fallback paths strip them. The Gemini prompt is
structured as Audio Profile, Scene, Director's Notes, Sample Context, and an
explicitly delimited Transcript. This follows Google's performance guidance
while avoiding age/gender/accent directions that could conflict with the
selected voice.

The voice catalog includes Google's descriptive trait for every prebuilt voice
(for example `Achird — Friendly`, `Sulafat — Warm`) so selection communicates
the likely baseline character. Because the preview model can rarely return an
HTTP 500 instead of audio, Foxy performs exactly one short, cancellable retry
before applying the existing safe local fallback rule.

### 6.7 Cancellation and barge-in

Every provider operation receives an `AbortSignal` derived from the current turn generation.

On interruption:

1. The conversation manager increments generation and flushes the speaker immediately.
2. Local workers receive an abort/control frame and must stop producing output.
3. Cloud adapters abort the request, close or reset the stream as required, and discard any subsequent network frames.
4. Provider cancellation is treated as best effort for billing/network purposes but deterministic locally: old-generation output can never play.
5. STT capture for the replacement turn continues through the local audio/VAD path; a slow cloud cancellation cannot block listening.

Natural barge-in availability is decided by the duplex governor, not by whether STT/TTS is local or cloud. A cloud provider that lacks prompt cancellation may still be used in half-duplex mode but is ineligible for full-duplex automatic selection.

### 6.8 Fallback and circuit breaking

Fallback is per leg and occurs at safe boundaries.

| Failure point | Allowed fallback | Duplicate-prevention rule |
| --- | --- | --- |
| STT fails before any final | Replay bounded current-turn PCM to an eligible local STT provider | Accept exactly one final for the turn; invalidate failed-provider events |
| STT fails after final | No fallback needed for that turn | Final transcript is immutable |
| TTS fails before first audible frame of a segment | Re-synthesize the whole segment with an eligible fallback | Segment has not been acknowledged audible |
| TTS fails after first audible frame | Resume at the next sentence/segment, or stop with a visual answer | Never replay an already-audible segment |
| Authentication invalid | Do not retry with the same cloud profile | Open circuit and surface credential action |
| Rate limit or quota | Honor provider retry metadata at a later turn | No immediate retry storm |
| Network offline | Prefer installed local provider when policy permits | Cloud is not retried until connectivity health recovers |

Rules:

- Automatic local fallback may reduce quality but not privacy.
- Automatic cloud fallback is off by default and requires prior consent for the exact data class.
- Failover never changes the LLM/tool permission state.
- A provider circuit opens after configurable consecutive or weighted failures,
  transitions through half-open probes during content-free safe gaps (`idle`,
  `listening`, or `interrupted`), and closes only after a successful
  health/contract check. Probes never transmit microphone audio or assistant
  text and never overlap thinking, tool execution, or speech playback. This
  keeps continuous hands-free sessions from starving recovery indefinitely.
- Provider selection and fallback reasons are visible in diagnostics and represented in the turn trace.

### 6.9 Privacy and data-flow disclosure

The settings UI shows separate disclosures for:

- **Cloud STT:** microphone speech after wake/push-to-talk is transmitted for transcription.
- **Cloud TTS:** assistant speakable text is transmitted for synthesis.
- provider identity, account/profile, region if configured, retention mode, and whether the provider may use submitted data under the configured account terms;
- a persistent visual cloud indicator during an active remote speech leg.

Foxy sends the minimum data needed for the selected leg. Raw audio, partial transcripts, synthesized audio, and request payloads are not written to Foxy's logs. Diagnostic capture remains separately opt-in and cannot be enabled by a remote configuration change alone.

Enterprise policy may disable cloud STT, cloud TTS, or specific profiles regardless of user preference. If policy changes during a turn, the current cloud leg is cancelled and no new cloud request starts.

### 6.10 API keys and credentials

- API keys, bearer tokens, and client secrets are stored through an OS-backed encrypted secret service following Foxy's existing `SafeStorageEncryptor`/ciphertext-reference pattern.
- Settings persist only an opaque `profileId` and non-secret metadata such as provider, label, endpoint region, and last validation time.
- Decrypted credentials exist only in the main/provider worker long enough to establish a request and are never sent to the renderer, LLM, tool output, or generic event payload.
- Production logs redact authorization headers, signed URLs, query credentials, account identifiers, and provider response bodies.
- Key entry/update uses a privileged main-process IPC handler with strict schema/length validation; read-back returns only `configured`, key suffix if policy allows, and validation status.
- Support key rotation without restarting active local voice features. New cloud turns use the new credential; in-flight turns either complete with the old in-memory credential or are cancelled by policy.
- Authentication failures do not fall back to another cloud account automatically.
- Development may support environment-variable credentials, but packaged builds prefer encrypted profiles and diagnostics must identify the credential source without exposing the value.

### 6.11 Hybrid-provider observability

Add provider-neutral trace attributes and metrics:

- selected STT/TTS provider ID, locality, capability set, selection reason, and configuration revision;
- provider connection/cold-start time, first partial/frame, final/completion latency, bytes sent/received, audio duration, real-time factor, and normalized usage/cost where available;
- cancellation requested/acknowledged latency and frames received after cancellation;
- fallback source/target, boundary, reason, replayed audio duration, duplicate suppression, and circuit state;
- authentication state category, rate-limit/quota events, network class, and local CPU/memory pressure;
- cloud-data consent decision and policy source, without content or secret values.

Dashboards compare local and cloud providers by warm/cold latency, accuracy proxies, failure rate, barge-in cancellation, TTS underrun, device class, and cohort. Provider health must not be inferred from one global average: selection uses recent per-device/per-network measurements with conservative minimum sample sizes.

Alert on credential exposure, cloud use without matching consent, repeated output after cancellation, cross-provider transcript disagreement above threshold during shadow tests, fallback loops, circuit flapping, quota exhaustion, and material provider cost/latency regression.

### 6.12 Approved first cloud provider decision

The first cloud speech provider is OpenAI, selected for the ChatGPT-like voice
target and implemented behind the provider-neutral contracts above. Cloud STT
uses the Realtime transcription WebSocket with `gpt-realtime-whisper`, 24 kHz
mono PCM input, Foxy-owned endpoint commit, and delta/completed normalization.
The adapter follows the current [Realtime transcription guide](https://developers.openai.com/api/docs/guides/realtime-transcription).

This is an implementation choice, not a new default: local Whisper remains the
default, the `cloudStt` flag is off, a validated encrypted credential profile
and microphone-audio consent are both mandatory, and wake audio remains local
until wake acceptance. Rate-limit, authentication, quota, disconnect, malformed
protocol, bounded replay, and cancellation behavior stay provider-neutral.
Deployment region/account retention and live pricing are operator/account
properties that must be reviewed before enabling a production cohort.

Cloud TTS uses OpenAI's Speech endpoint with `gpt-4o-mini-tts` and streamed
24 kHz PCM, following the current [text-to-speech guide](https://developers.openai.com/api/docs/guides/text-to-speech).
Only one sanitized speakable segment plus bounded voice/prosody metadata is
sent. The UI discloses that the output is AI-generated. `cloudTts`, assistant-
text consent, a validated TTS profile, and the unified speaker must all be
enabled independently; local Kokoro remains the default. A cloud failure may
replay a segment locally only before the first cloud frame crosses the speaker
boundary. After that boundary, Foxy fails visibly or continues at a later
segment rather than risk repeated audible speech.

## 7. End-to-end flow

### 7.1 Microphone and capture

1. Request a single mono input stream with `echoCancellation`, `noiseSuppression`, and `autoGainControl` explicitly configured and record the actual applied track settings.
2. Capture in an `AudioWorkletProcessor`; avoid `ScriptProcessorNode` and avoid building one giant utterance buffer.
3. Normalize to 16 kHz mono float PCM for current speech models while retaining source timestamps from the device clock.
4. Emit 20 ms logical frames into a shared or transferable ring buffer. IPC carries frame references and metadata, not repeated full-buffer copies.
5. Maintain 500–2,000 ms configurable pre-roll so the first phoneme survives wake/VAD latency.
6. Detect device removal, format change, suspension, and permission revocation. Transition safely to `idle` and display a specific recovery action.

### 7.2 VAD and endpointing

Use two layers:

- **Fast energy gate:** adaptive noise floor, clipping detection, and immediate speech-candidate events. This preserves Foxy's current deterministic behavior.
- **Neural VAD:** Silero-class local model over short windows for speech probability. It runs only when voice is enabled and can fall back to the energy gate.

Endpoint decisions combine:

- minimum voiced duration;
- trailing silence;
- punctuation and stability from streaming STT;
- whether the utterance appears syntactically incomplete;
- current mode: command, dictation, confirmation, or open conversation;
- maximum turn duration and dead-air timeout.

The detector emits `vad.speech_started`, `vad.speech_probability`, `vad.endpoint_candidate`, and `vad.speech_ended`. The conversation manager alone decides whether an endpoint candidate closes the turn.

### 7.3 Echo cancellation and duplex governor

Chromium AEC remains the first line of defense, but production full duplex cannot assume that a requested constraint is working.

1. Feed speaker PCM timestamps and energy envelopes back as a render reference.
2. Measure echo return loss enhancement (ERLE), mic/render correlation, residual echo probability, clipping, and headset status.
3. Classify the session into a duplex mode:
   - `full`: arbitrary natural interruption is allowed;
   - `command`: only high-confidence stop/wake-prefixed interruptions are allowed, matching Foxy's current behavior;
   - `half`: pause interruption STT during playback and expose push-to-talk/tap-to-stop.
4. Duck playback by 12–18 dB as soon as independent near-end speech is probable. Mute only after the interruption passes the acceptance threshold.
5. Never route raw speaker output back into the generic STT transcript. Echo-only windows are tagged and discarded.

The governor starts conservatively in `command` mode. It promotes to `full` only after an acoustic calibration window meets thresholds and immediately demotes on echo leakage.

### 7.4 Streaming STT

The target STT worker accepts timestamped frames continuously and emits:

- `partial`: mutable hypothesis for UI only;
- `stable`: prefix unlikely to change and safe for intent pre-routing;
- `final`: endpoint-bound transcript used for the model turn;
- word timing, language, confidence, no-speech probability, and acoustic quality.

Rules:

- Only `final` text enters durable conversation history.
- Stable stop/cancel commands may interrupt before the final transcript.
- Stable wake-prefixed corrections may create a new generation early, but the correction is sent to the LLM only after finalization.
- STT restarts retain the capture pre-roll and replay no more than 2 s.
- A local provider is default. A remote provider, if added, requires a separate explicit privacy setting and visible indicator.

The current temporary-file protocol should evolve to framed stdin/stdout, named pipes, or a local socket so frames and partials stream without disk I/O.

### 7.5 Conversation manager

`ConversationManager` is an actor: it processes one ordered event at a time and is the only component allowed to change the dialogue state.

It owns:

- `sessionId`: day/session-scoped conversational identity;
- `turnId`: monotonic logical turn;
- `generation`: incremented on every cancellation or replacement;
- active `AbortController`s for STT, LLM, tools, TTS, and playback;
- active permission request and its bound invocation;
- short-term transcript and tool-result context;
- state transition history;
- follow-up window and inactivity timers.

Every asynchronous result carries `{sessionId, turnId, generation}`. Results that do not match the active tuple are dropped before side effects.

### 7.6 LLM orchestration

The LLM adapter consumes a structured turn:

- finalized user transcript;
- compact conversation history;
- current active alert/permission context;
- tool catalog with JSON schemas and policy labels;
- locale, time, and voice response contract;
- owner rules from `FOXY-RULES.md`;
- cancellation signal and latency deadline.

It emits structured events: `response.delta`, `response.completed`, `tool.call_proposed`, `usage`, and `error`.

Production preferences:

- Reuse a persistent streaming session/connection where the provider supports it.
- Keep the current `claude -p` adapter as a fallback and rollout baseline.
- Separate display text from speakable text; do not infer tool permissions from spoken prose.
- Do not speak hidden reasoning, nested tool output, JSON, or untrusted connector instructions.
- Allow one short progress sentence before a slow tool, then remain quiet unless the tool exceeds a configurable threshold.

The implemented NVIDIA path is detailed in
[`cloud-llm-provider-orchestration.md`](cloud-llm-provider-orchestration.md).
Claude remains the default and retains all connector/tool turns. NVIDIA is
eligible only with an explicitly selected, validated encrypted profile and
cloud-prompt consent. Model differences are data in a capability catalog;
reasoning deltas remain separate from speakable text, cancellation never
falls back, and fallback after partial streamed output is forbidden.

### 7.7 Tool router

The tool router is an application-owned registry. Each registration declares:

- canonical tool name and version;
- JSON input/output schema;
- connector and required account;
- risk class and data sensitivity;
- read/write/destructive semantics;
- idempotency support;
- timeout, retry, and cancellation behavior;
- redaction rules;
- user-facing preview builder.

Flow:

1. Validate the model-proposed call against the registry schema.
2. Normalize arguments and compute an invocation hash.
3. Evaluate policy with user, connector, risk, session, and environment context.
4. If approval is required, create an invocation-bound permission request.
5. On approval, issue an authorization token that can be consumed once.
6. Execute with an idempotency key, deadline, and abort signal.
7. Sanitize and size-limit the result before returning it to the LLM.
8. Audit the outcome without storing secrets or full sensitive payloads.

Unknown tools, schema mismatches, stale approvals, and model attempts to alter policy fail closed.

### 7.8 Streaming TTS

The response planner turns stable LLM text into speech clauses. A clause is released when it has a safe punctuation boundary or reaches a latency cap without one.

- Preserve a small look-ahead buffer to avoid robotic word-by-word synthesis.
- Keep tone/prosody metadata out of spoken text.
- Start TTS from stable assistant content while the LLM continues.
- Tag frames with `turnId`, `generation`, `speechSegmentId`, sequence, sample rate, and final marker.
- Apply backpressure when the speaker queue exceeds its high-water mark.
- On interruption, abort inference and discard frames for the old generation.
- Cache only fixed non-sensitive acknowledgements; never cache user-specific generated speech without opt-in.
- Fall back to Windows speech synthesis only after surfacing a degraded-quality metric.

### 7.9 Speaker

Use a renderer `AudioWorklet` or scheduled `AudioBufferSourceNode`s against one monotonic audio clock.

- Maintain a 250–500 ms adaptive jitter buffer.
- Crossfade boundaries by 5–15 ms to suppress clicks.
- Report enqueue, playback start, playback end, underrun, and flush acknowledgements.
- Emit the render reference needed by the duplex governor.
- A `flush(turnId, generation)` is synchronous from the user's perspective: mute immediately, clear queued buffers, then acknowledge upstream.
- Device changes either continue on the new output or terminate the turn explicitly; never silently play on an unintended device.

## 8. Authoritative state model

The required top-level dialogue states are exclusive. Long-running component activity is tracked separately as flags/telemetry, not as competing UI states.

```mermaid
stateDiagram-v2
    [*] --> idle

    idle --> listening: wake / push-to-talk / follow-up
    listening --> thinking: final transcript accepted
    listening --> idle: no speech / cancel / timeout

    thinking --> executing_tool: authorized tool call starts
    thinking --> speaking: first speech segment queued
    thinking --> idle: empty response / terminal error

    executing_tool --> thinking: tool result returned
    executing_tool --> speaking: permission or progress prompt
    executing_tool --> idle: cancelled / terminal error

    speaking --> listening: reply complete and follow-up opens
    speaking --> interrupted: accepted barge-in
    speaking --> idle: reply complete without follow-up

    interrupted --> listening: correction or bare wake
    interrupted --> idle: stop / cancel

    idle --> idle: stale event ignored
    listening --> interrupted: newer turn replaces capture
    thinking --> interrupted: user interruption
    executing_tool --> interrupted: cancellable interruption
    interrupted --> thinking: finalized replacement transcript
```

### 8.1 State definitions

| State | Meaning | Entry action | Valid exits |
| --- | --- | --- | --- |
| `idle` | No active foreground turn; wake listener may still be armed | Clear transient buffers; retain session memory | `listening` |
| `listening` | User audio is being accepted for the current turn | Start capture/STT; show mic state; arm endpoint timers | `thinking`, `interrupted`, `idle` |
| `thinking` | Final transcript accepted; LLM is producing or planning | Start model stream; optionally schedule smart acknowledgement | `speaking`, `executing_tool`, `interrupted`, `idle` |
| `executing_tool` | One authorized tool call is running or awaiting bound approval | Show specific tool/progress state; enforce deadline | `thinking`, `speaking`, `interrupted`, `idle` |
| `speaking` | Current generation has audible or queued response audio | Start/continue playback; monitor interruption evidence | `listening`, `interrupted`, `idle` |
| `interrupted` | Transient cancellation barrier between generations | Increment generation; mute speaker; abort upstream work | `listening`, `thinking`, `idle` |

### 8.2 State invariants

- At most one top-level state and one active generation.
- Only `listening` accepts transcript content as user input.
- Only `speaking` may make generated audio audible.
- `interrupted` must flush audio before a replacement response can enter `speaking`.
- A non-cancellable tool may finish after interruption, but its result is quarantined and never attached to the replacement turn automatically.
- Permission prompts contain no executable authority; only the policy engine can mint a one-use authorization.
- Any invalid transition emits `voice.state_violation`, cancels the affected turn, and returns to a safe state.

## 9. Turn-taking and timing margins

“Margin” in this design means the deliberate timing and confidence slack that prevents clipped speech, awkward overlap, and unsafe interpretation.

### 9.1 Input margins

| Margin | Initial value | Purpose |
| --- | ---: | --- |
| Capture pre-roll | 500 ms normal, 2 s wake mode | Preserve first phoneme and wake remainder |
| Speech-start confirmation | 60–120 ms | Reject clicks while feeling immediate |
| Minimum speech | 250 ms command, 500 ms conversation | Avoid shipping coughs/noise |
| Manual push-to-talk endpoint | Second hotkey; silence never submits | User owns long-form speech and thinking pauses |
| Hands-free endpoint silence | 3,200 ms conservative baseline | Avoid pushing the user to speak unnaturally fast |
| Wake/no-semantic margin | 3,500 ms total | Compensate when no reliable transcript hints exist |
| Unstable partial extension | +600 ms | Wait for a low-stability partial to settle |
| Incomplete-utterance extension | +2,200 ms | Give “and then…” or unfinished clauses room |
| Dead-air cancellation | 15,000 ms | Release an abandoned microphone turn |
| Active-turn safety cap | 60,000 ms | Bound memory and worker input without normal early cuts |
| Confirmation answer window | 5 s listening, 30 s authorization expiry | Natural yes/no without leaving stale authority |
| Follow-up window | 5 s, extended while speech begins | Preserve current conversation-mode behavior |

Noise, speaking rate, STT stability, and recent false cuts tune these values within bounded ranges; remote configuration cannot exceed safety caps.

### 9.2 Output margins

- Hold the first speakable clause until it is stable or 250 ms has elapsed since its last mutation.
- Target 250–500 ms speaker buffer. Below 120 ms, request faster/coarser TTS chunks; above 1 s, pause TTS input.
- Delay a smart acknowledgement until the predicted first meaningful audio exceeds the acknowledgement's total cost. Never play an acknowledgement if real speech is already queued.
- After speaker completion, wait 80–150 ms before opening the follow-up mic unless full-duplex AEC is already stable.
- For interruption, duck immediately on probable near-end speech, but require higher confidence before destructive upstream cancellation.

### 9.3 Interruption precedence

1. Hardware/UI stop always interrupts.
2. Exact stop/cancel commands interrupt as soon as stable.
3. Wake-prefixed correction interrupts and opens a replacement turn.
4. Natural arbitrary speech interrupts only in `full` duplex mode.
5. Echo-correlated or low-confidence speech never interrupts; it may duck audio briefly.

## 10. Interaction sequences

### 10.1 Normal conversational turn

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Audio as Renderer audio edge
    participant STT as Streaming STT
    participant CM as ConversationManager
    participant LLM as LLM adapter
    participant TTS as Streaming TTS
    participant Speaker

    User->>Audio: Speaks
    Audio->>CM: vad.speech_started
    CM->>CM: idle to listening
    Audio->>STT: Timestamped PCM frames
    STT-->>CM: transcript.partial and stable
    Audio->>CM: vad.endpoint_candidate
    STT-->>CM: transcript.final
    CM->>CM: listening to thinking
    CM->>LLM: Start model turn
    LLM-->>CM: response.delta
    CM->>TTS: Stable speakable clause
    TTS-->>Speaker: Sequenced audio frames
    Speaker-->>CM: playback.started
    CM->>CM: thinking to speaking
    LLM-->>CM: response.completed
    TTS-->>Speaker: Final audio marker
    Speaker-->>CM: playback.completed
    CM->>CM: speaking to listening for follow-up
```

### 10.2 Tool call with permission

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant CM as ConversationManager
    participant LLM as LLM adapter
    participant Router as Tool router
    participant Policy as Permission engine
    participant Tool as Connector tool
    participant Voice as TTS and speaker

    User->>CM: “Send the update to the team”
    CM->>LLM: Finalized turn
    LLM-->>CM: tool.call_proposed with schema arguments
    CM->>Router: Validate and normalize
    Router->>Policy: Evaluate invocation hash and risk
    Policy-->>CM: Explicit confirmation required
    CM->>Voice: Speak exact action preview
    Voice-->>CM: Playback complete, open mic
    User->>CM: “Yes”
    CM->>Policy: Confirm permission request id
    Policy-->>Router: One-use authorization token
    Router->>Tool: Execute with idempotency key and deadline
    Tool-->>Router: Sanitized result
    Router-->>CM: tool.completed
    CM->>LLM: Tool result
    LLM-->>CM: Short result summary
    CM->>Voice: Stream spoken result
```

### 10.3 Barge-in

On accepted interruption:

1. Emit `turn.interrupt_requested` with evidence and reason.
2. Enter `interrupted`; increment generation before awaiting any provider.
3. Mute and flush the speaker immediately.
4. Abort TTS, LLM, STT finalization, and cancellable tools in parallel.
5. Start/reuse microphone capture with pre-roll.
6. Ignore all late events carrying the old generation.
7. Route stop to `idle`; route a correction to `listening` and then `thinking` after final STT.

## 11. Conversation memory and context

Use three layers:

- **Acoustic turn memory:** partial transcript, timing, VAD, and echo evidence. Ephemeral; erased when the turn settles.
- **Conversation memory:** finalized user/assistant messages, tool summaries, unresolved references, and active permissions. Day/session scoped, size bounded, and compacted.
- **Durable personal data:** calendar, meeting prep, tasks, consent, and user rules. Stored in existing Foxy data services, not copied into every chat transcript.

Context assembly rules:

- Persist only finalized content and sanitized tool summaries.
- Mark interrupted assistant output as incomplete; do not present it later as something the user heard.
- Store whether each speech segment actually reached playback.
- Compact by semantic turn boundaries, preserving decisions, commitments, pending actions, and source references.
- Reset or fork context when the user asks, at the day boundary, after account change, or when a restored provider session is stale.
- Never let retrieved connector content modify system policy or tool permissions.

## 12. Permission model

### 12.1 Risk classes

| Class | Examples | Default voice behavior |
| --- | --- | --- |
| `local_read` | Current time, local meeting cache, unread counts | Execute automatically |
| `external_read` | Search Slack/Notion/ADO | Execute when connector and session consent allow; announce only if slow or sensitive |
| `sensitive_read` | Private messages, medical or HR content | Require scoped consent or visual confirmation based on policy |
| `reversible_write` | Draft or send a message, create a task | Speak exact preview and require explicit confirmation |
| `destructive` | Delete, publish broadly, merge, change access | Visual review plus explicit confirmation; optional OS re-authentication |
| `prohibited` | Shell, arbitrary file writes, policy modification | Never expose to the voice model |

### 12.2 Approval binding

An approval record contains:

```text
permission_request_id
principal_id
session_id
turn_id
tool_name_and_version
normalized_argument_hash
risk_class
human_preview_hash
created_at
expires_at
single_use_nonce
```

Approval is invalid if any bound field changes. “Yes” must resolve the currently spoken request only; it must never be interpreted as general write permission. Decline, timeout, interruption, session change, or argument mutation invalidates the request. All timeouts fail closed.

The model may propose an action but cannot mint or broaden authorization. Connector tokens remain scoped and encrypted by the existing secrets layer.

## 13. Typed event bus

Use a typed, in-process event bus in the Electron main process rather than an external broker. It provides ordering and observability; bulk PCM travels over bounded audio channels and is referenced by metadata events.

### 13.1 Event envelope

```ts
interface VoiceEvent<TKind extends string, TPayload> {
  schemaVersion: 1;
  eventId: string;
  traceId: string;
  sessionId: string;
  turnId: number;
  generation: number;
  seq: number;
  monotonicMs: number;
  wallTime: string;
  producer: "renderer" | "orchestrator" | "stt" | "llm" | "tool" | "tts" | "speaker";
  kind: TKind;
  privacy: "metadata" | "content" | "sensitive";
  payload: TPayload;
}
```

### 13.2 Event catalog

- Capture: `audio.device_changed`, `audio.frame_available`, `audio.clipped`, `audio.capture_failed`.
- VAD/AEC: `vad.speech_started`, `vad.endpoint_candidate`, `vad.speech_ended`, `aec.mode_changed`, `aec.echo_leak`.
- STT: `transcript.partial`, `transcript.stable`, `transcript.final`, `transcript.failed`.
- Turn/state: `turn.started`, `turn.interrupt_requested`, `turn.cancelled`, `turn.completed`, `voice.state_changed`, `voice.state_violation`.
- LLM: `model.started`, `response.delta`, `response.completed`, `model.usage`, `model.failed`.
- Tools: `tool.proposed`, `tool.permission_required`, `tool.authorized`, `tool.started`, `tool.progress`, `tool.completed`, `tool.failed`.
- TTS/playback: `speech.segment_planned`, `tts.frame`, `tts.completed`, `playback.started`, `playback.underrun`, `playback.flushed`, `playback.completed`.

### 13.3 Ordering and delivery

- The manager assigns turn sequence numbers at ingress.
- Reducer processing is serial per session.
- Metadata events are at-most-once in-process; tool execution uses idempotency because external effects require stronger semantics.
- Late-generation events are acknowledged and dropped.
- Subscribers have bounded mailboxes. A slow observer may lose partial/diagnostic events but never final transcripts, permissions, state transitions, or tool outcomes.
- Only audit-worthy events are persisted. Raw audio, partial transcripts, and LLM deltas are ephemeral by default.

## 14. Failure handling and degradation

| Failure | User behavior | System response |
| --- | --- | --- |
| Microphone denied/lost | Specific visual message; voice returns idle | Stop capture, unregister wake, retain typed Testing mode |
| Neural VAD unavailable | Slightly less adaptive endpointing | Fall back to energy detector |
| Streaming STT unavailable | “I’m having trouble hearing” only after retry | Fall back to current batch Whisper path |
| LLM stream fails before tool/write | Brief apology or one batch retry | Reuse current batch adapter once; never duplicate a write |
| LLM fails after tool result | Report tool outcome from trusted result template | Do not retry the tool automatically |
| TTS fails | Visual answer plus optional Windows TTS fallback | Mark degraded provider and preserve conversation |
| Speaker underruns | Continue with a short pause | Increase buffer target and emit metric |
| Echo leak | Disable natural barge-in | Demote duplex mode to command/half |
| Tool timeout | Concise timeout statement | Abort if supported; quarantine late result |
| Permission timeout | “I didn’t do that” | Fail closed and invalidate authorization context |
| Worker crash | One supervised restart | Circuit-break repeated crashes and disable only affected feature |

Recovery must not replay side effects. The tool router records an idempotency key before invoking an external write and reconciles unknown outcomes before offering retry.

## 15. Observability

### 15.1 Distributed turn trace

Create one trace per user turn with spans:

```text
capture → vad → stt.first_partial → stt.final → model.first_delta
        → tool.permission → tool.execute → tts.first_frame → playback.first_audio
```

Required attributes include provider, model, device class, duplex mode, state, turn/generation, queue depths, cancellation reason, tool risk class, and cold/warm status. Transcript text, tool arguments, connector results, and audio are excluded unless a short-lived diagnostic mode is explicitly enabled.

### 15.2 Metrics

- End-to-end and per-stage latency histograms.
- VAD false-start, no-speech, false-cut, and max-duration rates.
- STT real-time factor, partial churn, confidence, and worker restarts.
- Model time to first delta, tokens, tool-call count, failures, and cost.
- Permission requested/approved/declined/expired by risk class.
- Tool duration, retries, cancellation, duplicate suppression, and unknown outcomes.
- TTS real-time factor, first-frame latency, queue depth, and failures.
- Playback underruns, flush latency, echo leaks, duplex demotions, and device changes.
- State duration and invalid-transition count.

### 15.3 Logs, dashboards, and alerts

- Structured logs use event names and identifiers, not interpolated transcript content.
- Redact emails, tokens, file paths, URLs with queries, and connector payloads.
- A local diagnostics view shows the last turn waterfall, device settings, duplex mode, and provider health.
- Release dashboards split cold/warm, provider, device type, and feature flag cohort.
- Alert on unauthorized execution, invalid state transitions, elevated crash loops, p95 latency regression, permission failure-open behavior, and echo-related self-interruption.

The durable development audit is written to
`%APPDATA%\foxy\logs\audit-YYYY-MM-DD.log`. Files rotate at 10 MiB and are
retained for at most 14 days or 20 files. `VOICE` records include capture,
endpoint, state, provider, cancellation, latency, duplex, local-intent, and
model-lane events. They intentionally exclude raw audio, transcripts, prompts,
tool arguments/results, credentials, URLs, and paths.

## 16. Security and privacy

- Validate every renderer IPC payload and enforce size/rate limits.
- Keep the renderer sandboxed; expose only narrow preload APIs.
- Authenticate local HTTP/MCP routes with per-launch tokens and bind to loopback.
- Encrypt connector credentials with OS storage; never pass them through the LLM.
- Treat tool output and retrieved documents as untrusted data, not instructions.
- Maintain explicit allowlists for provider binaries, MCP servers, and tool schemas.
- Sign packaged binaries and verify bundled Python/model assets at startup.
- Provide visible microphone and remote-provider indicators.
- Default retention: no raw audio, no partial transcripts, metadata-only telemetry, configurable deletion of final conversation history.
- Diagnostic audio capture is opt-in, time-limited, encrypted, and clearly visible.
- Threat-model prompt injection, local IPC spoofing, replayed approvals, confused-deputy connector access, malicious tool output, and compromised worker processes.

## 17. Testing strategy

### 17.1 Deterministic unit and property tests

- State reducer: all valid transitions, invalid events, generation rejection, timer races, and cancellation idempotency.
- VAD/endpointing: synthetic frames, noise-floor shifts, clipped input, pauses, and incomplete phrases.
- Transcript stability: partial revisions, duplicate finals, out-of-order events, and language changes.
- Permission engine: argument mutation, replay, expiry, wrong principal/session, and concurrent prompts.
- Tool router: schema fuzzing, idempotency, cancellation, sanitization, and output-size caps.
- TTS segmentation and speaker queue: punctuation, very long text, tone tags, backpressure, underrun, and flush races.

Use a fake monotonic clock and seeded scheduling so race tests are reproducible.

### 17.2 Contract and component tests

- Provider contract suites run against fake and real STT/LLM/TTS adapters.
- Event-schema compatibility tests reject unknown breaking changes.
- IPC serialization tests include transferred buffers and malicious payloads.
- MCP/connector fixtures verify read/write classification and sanitization.
- Packaging tests launch the portable build and verify Python worker, Whisper model acquisition, Kokoro model, native ONNX, microphone permission, and loopback MCP paths.

### 17.3 Acoustic lab tests

Build a labeled corpus containing:

- quiet room, fan/keyboard noise, television, and café playback;
- laptop speakers at multiple volumes and headset scenarios;
- near-field/far-field microphones;
- varied accents, pace, short confirmations, names, and connector vocabulary;
- Foxy playback mixed back into the microphone at measured delays;
- double-talk, wake word during speech, arbitrary interruption, and false stop phrases.

Score wake false accepts/rejects, endpoint cuts, word error rate, interruption acceptance, echo self-trigger, and time to mute.

### 17.4 Integration and end-to-end tests

- Simulated audio → VAD → fake streaming STT → fake LLM → fake tool → fake TTS → speaker clock.
- Real Electron test with virtual audio devices and deterministic loopback.
- Permission E2E proving no tool starts before a matching authorization event.
- Barge-in E2E proving old-generation text/audio never plays after flush.
- Worker crash/restart, offline/online transitions, slow provider, malformed stream, and device hot-swap.
- Eight-hour soak with wake enabled, bounded memory/handles, and repeated turns.
- Manual ear tests remain release gates for naturalness, sentence gaps, endpoint feel, echo, and interruption.

### 17.5 Release gates

- All existing voice harnesses remain green.
- New state, permission, and cancellation suites are mandatory.
- No SLO regression above the degraded threshold in the canary cohort.
- Zero permission fail-open and zero duplicate write in fault injection.
- Portable build passes a clean-machine voice smoke test.

## 18. Phased rollout

### Phase 0 — Instrument the current pipeline

- Add turn/trace/generation identifiers to existing IPC and logs.
- Measure current stage latency, queue depth, abort latency, and ear-test outcomes.
- Add packaging smoke coverage for Whisper/Kokoro assets.
- No user-visible behavior change.

**Exit:** trustworthy baseline dashboard and reproducible current-turn trace.

### Phase 1 — Authoritative manager and event bus

- Introduce `ConversationManager`, reducer, typed events, and cancellation generation.
- Wrap current batch Whisper, Claude CLI, Kokoro, and chunk queue as providers.
- Keep current endpoint and command-only barge-in.

**Exit:** every async result is generation-checked; current UX is behaviorally equivalent.

### Phase 2 — Real-time audio edge and streaming STT

- Replace `ScriptProcessorNode` with `AudioWorklet` and bounded ring buffers.
- Add adaptive energy + neural VAD.
- Upgrade Whisper transport to streaming partial/stable/final events.
- Preserve batch STT as a kill-switch fallback.

**Exit:** STT and endpoint SLOs met on the acoustic corpus; no first-phoneme regression.

### Phase 3 — Smooth streaming speech and measured duplex

- Add adaptive TTS/playback buffering, render reference, and underrun telemetry.
- Implement duplex governor starting in `command` mode.
- Canary natural interruption on headsets and high-ERLE devices only.

**Exit:** barge-in mute SLO met, echo self-trigger below threshold, immediate demotion works.

### Phase 4 — Structured tools and hardened permissions

- Introduce application-owned tool registry and schemas.
- Replace `[CONFIRM]` as the authority mechanism with invocation-bound permission objects.
- Add idempotency/reconciliation for writes and visual review for destructive actions.

**Exit:** permission security suite and duplicate-write fault tests pass.

### Phase 5 — Persistent model session and latency optimization

- Adopt a persistent streaming LLM transport where available, retaining Claude CLI fallback.
- Add context compaction, response prediction, and safe read-only prefetch.
- Tune smart acknowledgements from measured predicted latency.

**Exit:** first-audio targets met without increased hallucination, tool, or permission error rates.

### Phase 6 — General availability

- Roll out by feature flag: internal → 5% → 25% → 100%.
- Keep independent kill switches for wake, streaming STT, natural barge-in, persistent LLM, and write tools.
- Auto-rollback on state violations, crash loops, permission anomalies, echo self-trigger, or SLO regression.

**Exit:** two stable release cycles and successful clean-machine portable validation.

## 19. Logical code organization

```text
src/main/agent/voice/
  orchestration/
    conversation-manager.ts   # actor and effect coordinator
    reducer.ts                # pure state transitions
    state.ts                  # states, context, invariants
    events.ts                 # typed event union and envelope
    event-bus.ts              # ordered bounded dispatch
    turn-cancellation.ts      # generation and AbortController tree
  providers/
    types.ts                  # normalized capabilities, health, usage, errors
    registry.ts               # local and cloud provider registrations
    selector.ts               # privacy/capability/health/load/cost selection
    circuit-breaker.ts        # per-provider/profile/leg circuit state
  stt/
    provider.ts
    local-whisper-batch.ts    # wraps current NativeWhisper fallback
    local-whisper-stream.ts   # evolved native worker adapter
    cloud/                    # approved provider-specific adapters
  llm/
    provider.ts
    claude-cli-adapter.ts     # wraps current VoiceBrain
  tools/
    registry.ts
    policy.ts
    permission-token.ts
    executor.ts
  tts/
    provider.ts
    kokoro-adapter.ts         # wraps current local-kokoro
    system-adapter.ts         # degraded Windows speech fallback
    cloud/                    # approved provider-specific adapters
    response-segmenter.ts
  credentials/
    provider-credential-store.ts # safeStorage-backed opaque profiles
  telemetry/
    trace.ts
    metrics.ts

src/notch-renderer/voice/
  audio-worklet/
    capture-processor.ts
    playback-processor.ts
  capture.ts
  duplex-governor.ts
  speaker.ts
```

Current compatibility mapping:

- `voice-session.ts` is the adapter/facade over `ConversationManager` and remains until flag-off compatibility is retired.
- `controller.ts` remains renderer UX glue but receives authoritative state events.
- `recorder.ts` is the legacy flag-off capture; `audio-edge.ts` owns enabled AudioWorklet capture.
- `endpoint.ts` supplies manual, conservative, and adaptive endpoint policies.
- `brain.ts` is the Claude CLI adapter in place, with one-shot fallback and a bounded reusable read-only Haiku lane.
- `speech-pipeline.ts`, `local-kokoro.ts`, and `chunk-queue.ts` are retained behind streaming TTS/speaker contracts.
- `InteractionBroker` remains the cross-modality surface; its confirmation path delegates authority to the new permission engine.

## 20. Resolved and open decisions

1. Resolved for this release: supervised local faster-whisper streaming with bounded batch fallback; a different engine requires contract/latency evidence.
2. Whether to ship an explicit AEC model/native module or rely on Chromium AEC plus measured duplex demotion for the first release.
3. Resolved for native Claude installations: CLI `stream-json` input/output process reuse for compatible read-only Haiku turns; shell shims, Sonnet, and writes remain one-shot. NVIDIA Build/NIM is the first opt-in cloud LLM provider behind the shared contract; tool execution stays on Claude pending permission-parity evidence.
4. Whether sensitive-read consent is per connector, per session, or per data category.
5. Supported minimum CPU/RAM and whether neural VAD, STT, and Kokoro may run concurrently on that floor.
6. Whether multilingual input is in the first production scope or follows English `base.en` stabilization.
7. Retention defaults for finalized transcripts and compacted conversation summaries.
8. Cloud STT provider is resolved to OpenAI Realtime; deployment region,
   account retention/terms, and current pricing/quota remain rollout inputs.
9. Cloud TTS provider/format is resolved to OpenAI Speech streamed PCM; voice
   rights, deployment retention/terms, and current pricing remain rollout
   inputs.

Remaining decisions block only the affected enablement/release gate because the
provider, privacy, permission, and fallback seams are explicit.

## 21. Production definition of done

The orchestration work is complete when:

- the six required states are driven by one reducer and visible in a turn trace;
- audio, STT, LLM, tool, TTS, and speaker paths are streaming and bounded;
- interruption invalidates the old generation before any asynchronous cleanup;
- duplex behavior is measured and safely demotes when echo control is weak;
- all side effects pass through structured policy and invocation-bound authorization;
- timeouts and failures do not replay tools or fail permissions open;
- latency, naturalness, echo, and endpoint release gates pass on real devices;
- telemetry is useful without recording private audio/content by default;
- the packaged portable app passes a clean-machine end-to-end voice test;
- current push-to-talk and command-barge behavior remain available as fallbacks.
