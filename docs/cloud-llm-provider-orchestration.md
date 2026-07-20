# Foxy Cloud LLM Provider Orchestration

**Status:** NVIDIA Build/NIM foundation implemented; live-key acceptance pending<br>
**Date:** 2026-07-20<br>
**Source of truth:** [`voice-agent-orchestration.md`](voice-agent-orchestration.md) and [`voice-agent-implementation-plan.md`](voice-agent-implementation-plan.md)

## Outcome

Foxy can keep Claude CLI as its default conversation brain or explicitly use an
NVIDIA Build API profile. The integration is provider-neutral, streaming,
cancellable, consent-gated, credential-redacted, and model-capability aware.
Cloud selection never changes the existing tool permission boundary.

```mermaid
flowchart LR
  CM["Conversation manager"] --> HB["Hybrid voice brain"]
  HB -->|"default or tool lane"| CC["Claude CLI adapter"]
  HB -->|"consent + valid profile"| MR["Capability router"]
  MR --> NC["Normalized chat request"]
  NC --> NV["NVIDIA OpenAI-compatible API"]
  NV --> SE["SSE decoder"]
  SE -->|"text deltas only"| TTS["Streaming TTS"]
  SE -->|"reasoning metadata"| DROP["Not displayed or spoken"]
  SE -->|"failure before output"| FB["Optional Claude fallback"]
```

## Common provider contract

Every provider receives one normalized request: messages, optional system
prompt, task, tool schemas, response schema, sampling values, token limit, and
cancellation signal. It returns text deltas, separate reasoning deltas, tool
call deltas, usage, finish reason, or a categorized error. The NVIDIA adapter
uses `POST /v1/chat/completions`; streaming follows SSE `data:` records and
terminates on `[DONE]`.

The common adapter applies model-specific extensions from catalog data, not UI
conditionals:

| Model | Initial routing strengths | Request specialization | Use policy |
| --- | --- | --- | --- |
| `z-ai/glm-5.2` | Conversation, text, reasoning, tools | Seed 42; 16,384 output default | Commercial-capable default |
| `moonshotai/kimi-k2.6` | Tool use, vision/video, reasoning | Seed 0; 16,384 output default | Commercial-capable multimodal option |
| `nvidia/nemotron-3-ultra-550b-a55b` | Deep reasoning, tools, multilingual | Thinking enabled; 16,384 reasoning budget | Deliberate route |
| `minimaxai/minimax-m3` | Long multimodal/tool tasks | 8,192 output default | Non-commercial/evaluation; explicit opt-in only |
| `google/diffusiongemma-26b-a4b-it` | Fast conversation, vision, multilingual, structured output | Thinking enabled; 4,096 output default | Fast commercial-capable route |

Model definitions are declarative. Adding a model means adding one catalog
entry with capabilities, strengths, limits, defaults, extensions, latency
class, and license policy. Provider transport code remains unchanged.

## Selection and routing

The safe defaults are Claude CLI, cloud prompt consent off, automatic routing
off, and non-commercial models off. NVIDIA becomes eligible only when all are
true: NVIDIA is selected, the user explicitly consents to cloud prompt/context
transmission, the selected encrypted profile is an NVIDIA `llm` profile, and
the profile has passed validation.

With automatic routing off, Foxy uses the configured default model if it meets
the task capabilities. With routing on, deterministic capability and latency
scores select a model; a valid per-task override wins. A future router-model
recommendation may advise a catalog ID, but policy validates its capabilities
and license before accepting it. The advisor can never name an arbitrary model
or override privacy, permission, or license gates.

Tool and connector intents currently stay on Claude. This preserves Foxy's
exact-argument authorization hook and one-use permission tokens until a cloud
tool loop can prove the same invariants. Vision/video message types exist in
the common contract, but the current voice UI does not yet attach media.

## Streaming, cancellation, and fallback

- Text deltas enter the existing speech segmentation path immediately.
- Reasoning deltas are isolated and are never visible or speakable by default.
- The active request owns an `AbortController`; interruption aborts network
  reading and the old generation remains quarantined by voice orchestration.
- Cancellation never triggers fallback.
- An NVIDIA failure may fall back to Claude only when the owner enabled it and
  no NVIDIA text has been emitted. Once output begins, fallback is suppressed
  to prevent duplicate or contradictory speech.
- Provider switches start a new provider-native context rather than sending a
  Claude session identifier to NVIDIA or vice versa.

## Privacy, credentials, and observability

API keys use the existing main-process OS `safeStorage` profile store. The
renderer can create, rotate, delete, and test a profile but can only read
redacted metadata. Keys are sent only in the HTTPS `Authorization: Bearer`
header and must never appear in settings, request bodies, console/audit events,
fixtures, exceptions, or source control. This first Build integration also
pins the endpoint host to `integrate.api.nvidia.com`; self-hosted NIM endpoints
require a separate explicit trust/allowlist design rather than accepting an
arbitrary credential destination.

Content-free events record provider, catalog model ID, route/fallback reason,
operation, outcome, error category, total latency, first-output latency, and
input/output token counts. Prompts, context, response text, reasoning, tool
arguments/results, and credentials are excluded.

## Rollout

1. **Foundation — done:** normalized contracts, safe settings/migration,
   catalog, deterministic router, encrypted `llm` profiles, NVIDIA adapter,
   SSE/cancellation/error normalization, UI, audit metadata, and mock tests.
2. **Owner acceptance — pending:** rotate the exposed temporary keys, create
   one fresh NVIDIA profile in Settings, validate it, enable consent, and run
   cold/warm voice turns against each licensed model.
3. **Measured routing — pending:** compare first-token and completion latency,
   quality, error rate, token use, multilingual quality, and long-context
   behavior before enabling automatic routing by default.
4. **Cloud tool loop — future:** normalize tool-call assembly, route proposals
   through the existing registry/policy/token system, execute only authorized
   invocations, and return results without widening permission.
5. **Multimodal UI — future:** add explicit attachment consent and bounded
   image/video preprocessing before activating vision/video routes.

## Manual acceptance

1. Rotate every key pasted into chat and create a new NVIDIA key.
2. Open **Settings → Voice → Encrypted cloud profiles**, choose **Set up
   NVIDIA Build LLM**, paste the new key, create, and press **Test**.
3. Under **Conversation brain**, select the profile, enable cloud prompt
   consent, choose a model, then select **NVIDIA Build API**.
4. Ask an ordinary question. Logs must show `VOICE:llm-route provider=nvidia`
   and `VOICE:llm ... outcome=success`; the key and prompt must not appear.
5. Interrupt a long answer. No late text or speech may resume.
6. Revoke/disconnect the key. Before-output failure may use Claude only when
   fallback is enabled; otherwise the turn must fail clearly.
7. Ask for calendar/tool work. The route must remain `claude-cli`.

Official references: [NVIDIA NIM LLM API reference](https://docs.nvidia.com/nim/large-language-models/latest/api-reference.html), [NVIDIA NIM quickstart](https://docs.nvidia.com/nim/large-language-models/latest/get-started/quickstart.html), and the NVIDIA Build model pages for [GLM 5.2](https://build.nvidia.com/z-ai/glm-5.2), [Kimi K2.6](https://build.nvidia.com/moonshotai/kimi-k2.6), [Nemotron 3 Ultra](https://build.nvidia.com/nvidia/nemotron-3-ultra-550b-a55b), [MiniMax M3](https://build.nvidia.com/minimaxai/minimax-m3), and [DiffusionGemma](https://build.nvidia.com/google/diffusiongemma-26b-a4b-it).
