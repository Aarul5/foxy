# Foxy Voice Agent — v1 Design Spec

**Date:** 2026-06-26 · **Branch:** `foxy-connector` · **Status:** Draft for review
**Roadmap:** new item between meeting-prep (done) and note-taker. Builds on the
voice seams reserved in [AGENT-PLAN.md](../AGENT-PLAN.md) §11.

---

## 1. Goal & scope

Foxy **speaks** and **listens**: a push-to-talk voice assistant where the user
talks to Foxy and Foxy talks back, and **the existing actions/workflows work
through voice as well as the notch bubble**.

**v1 (this spec):** tap-to-toggle push-to-talk, **fully on-device speech**, two
behaviours fused by a hybrid router:

1. **Conversational** — free natural language → `claude -p` (subscription CLI)
   with tools (Foxy's own data + the user's Slack/Notion/ADO MCP) → spoken
   answer; multi-turn context kept across turns. _"Any meetings today?" → "Yes,
   5 — want them listed?" → "Yes" → reads them._
2. **Control** — when an alert is active (permission bubble / meeting-prep
   confirm / ready alert) or the user says a control word, resolve it **in-app,
   instantly** (no LLM): approve / deny / defer / yes / no / close / stop.

**Out of scope (deferred):** see §13.

---

## 2. Locked decisions

| Decision        | Choice                                                                      | Why                                                                                     |
| --------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Capture style   | **Tap-to-toggle + auto-stop** (VAD on ~1.5 s silence)                       | User pick; closest to the future conversational mode                                    |
| Trigger         | **Global hotkey** (reuse `global-shortcuts`) **+ click the mascot**         | Works unfocused; discoverable                                                           |
| STT             | **`@huggingface/transformers` Whisper `base.en` (WASM/ONNX, renderer)**     | Fully on-device, **zero native build / no electron-rebuild**, sub-second on short clips |
| VAD             | **`@ricky0123/vad-web`** (Silero ONNX)                                      | `onSpeechEnd` = auto-stop + 16 kHz Float32 ready for Whisper                            |
| Brain           | **`claude -p`** (subscription), `--resume` for multi-turn                   | No API key, no per-token cost; tap-to-talk tolerates ~1.5–3 s/turn                      |
| Foxy's own data | **Read-only stdio MCP server** over the agent DB, merged via `--mcp-config` | Clean, reusable by future text features; Claude calls tools as needed                   |
| TTS             | **`speechSynthesis`** (local Windows SAPI) in renderer                      | Built-in, zero dependency, on-device. Kokoro is phase 2                                 |
| Enablement      | **Off by default**; opt-in setting                                          | Same lazy/defensive discipline as the rest of the agent tree                            |

Validated against current sources (2026-06): `claude -p` supports
`--resume <session_id>` (id captured from `--output-format json`),
`--mcp-config` **merges** a custom server with the user's configured MCP
servers, `--allowedTools "mcp__<server>__*"`, `--permission-mode`. Transformers.js
v3 (`@huggingface/transformers`) runs Whisper in-renderer via onnxruntime-web
with no native module; `@xenova/transformers` is its legacy name.

---

## 3. Architecture

```
On-device (audio never leaves):
  tap → getUserMedia → VAD (auto-stop) → Whisper WASM → transcript
                                                          │ IPC → main
                                                          ▼
                                          ┌── Router (main) ──┐
       active alert? / control word?  ──► YES ──► resolve in-app  (InteractionBroker / permission verbs)
                                          └── NO ──► claude -p --resume  (Foxy-data MCP + Slack/Notion/ADO)
                                                          │
                                                          ▼  reply text
                                          Foxy speaks (TTS, local) ──► next turn keeps context (session resume)
```

Only **text** ever crosses the wire (transcript → Claude); audio stays local.

### Reused seams (already built — no rework)

- **`InteractionBroker`** (`src/main/interaction/`) — the VoiceSession registers
  as a third channel beside `NotificationChannel` + `FoxyInteractionChannel`,
  so alerts are **spoken** when voice is on, and a spoken answer settles the
  same pending promise as a button click.
- **`speakable`** field on every `InteractionRequest` — TTS reads this, not the
  visual text.
- **`FoxyInteractionChannel.getActive()`** — lets the router find the active
  bubble request + its options to resolve by voice.
- **`permissionManager.approveSelected/denySelected/deferSelected`** — the
  router's local verbs for the permission bubble (same verbs the hotkeys use).

---

## 4. Components (file-level)

### 4.1 `src/main/agent/voice/` (new, lazy/defensive)

- **`voice-session.ts`** — `VoiceSession implements InteractionChannel`
  (`id = "voice"`). Owns: the live `claude -p` session id; the turn state
  machine; barge-in/abort. `render(req)` → speak `req.speakable` (push to
  renderer TTS) and, if it has options, remember it as the "active spoken
  question". `dismiss(id)` → stop speaking it.
- **`router.ts`** — pure `routeUtterance(text, ctx) → RouterDecision` where
  `ctx = { hasPendingPermission, activeRequest, isSpeaking }`. Returns one of:
  `{kind:"control", verb}` · `{kind:"resolve", id, choiceId}` ·
  `{kind:"stop"}` · `{kind:"converse"}`. **Pure → unit-testable.**
- **`intents.ts`** — keyword/regex maps for control words
  (approve/allow/yes·deny/no·defer/later·close·stop/cancel/never mind) and a
  small option-matcher (utterance → an active request's option id). Pure.
- **`brain.ts`** — wraps `ClaudeCliInvoker` for the conversational turn:
  builds the `claude -p` args (`--resume`, `--mcp-config`, `--allowedTools`,
  `--permission-mode`, `--output-format json`, `--append-system-prompt`),
  runs, parses `.result` + `.session_id`. Voice-tuned system prompt
  (concise, spoken, ≤ ~3 sentences unless asked to list).
- **`index.ts`** — barrel.

### 4.2 `src/main/agent/voice/foxy-mcp/` (new) — read-only local-data MCP

- A tiny **stdio MCP server** (`@modelcontextprotocol/sdk` — **must be added**,
  not currently a foxy dep) that the `claude -p` turn launches via
  `--mcp-config`. Read-only tools:
  - `meetings_today` / `meetings_upcoming(withinHours)` → title, time, attendees
  - `meeting_prep_latest` / `prep_for(meetingId)` → the stored brief summary + file path
  - `pending_items` → pending permissions + recent unread notifications
- **DB access via HTTP proxy, not direct.** `better-sqlite3` is rebuilt for
  Electron's ABI; the MCP server runs as a plain `node` child of `claude`
  (different ABI) so it CANNOT load the binding. Instead the MCP server is a
  **thin stdio→HTTP proxy**: each tool does a `fetch` to **new read-only
  `/agent/voice/*` endpoints on Foxy's existing localhost hook HTTP server**
  (port passed via env). This keeps the DB single-owner (Electron, the writer),
  sidesteps the cross-process ABI/WAL problem, and reuses the existing server
  (no new port). No writes, no secrets; endpoints bound to localhost.

### 4.3 Renderer — `src/notch-renderer/voice/` (new)

- **`audio.ts`** — `getUserMedia({audio:{channelCount:1}})`, `@ricky0123/vad-web`
  (start on toggle-on; `onSpeechEnd(Float32@16k)` → STT), Whisper pipeline
  (`@huggingface/transformers`, `base.en`, bundled model, `allowRemoteModels=false`).
- **`tts.ts`** — `speechSynthesis.speak()`; `cancel()` for barge-in.
- Wired into `notch.tsx`: toggle state, mascot listening/thinking/speaking
  indicator, IPC bridge.

### 4.4 IPC — `src/shared/ipc-channels.ts` (add `VOICE_*`)

`VOICE_SET_ENABLED`, `VOICE_TOGGLE` (start/stop a turn), `VOICE_STATE`
(idle/listening/transcribing/thinking/speaking → renderer↔main), `VOICE_UTTERANCE`
(renderer → main: final transcript), `VOICE_SPEAK` (main → renderer: text to
TTS), `VOICE_STOP_SPEAKING` (barge-in).

### 4.5 Settings — `settings-manager`

`voiceEnabled` (bool, default false), `voiceHotkey` (string, default e.g.
`CommandOrControl+Shift+V`). Provider settings (`voiceSttModel`,
`voiceTtsProvider`) reserved for later; default local.

---

## 5. Turn flow

1. **Toggle on** (hotkey or mascot click) → renderer opens mic + VAD; mascot →
   _listening_; `VOICE_STATE=listening`.
2. **User speaks**, stops → VAD `onSpeechEnd` → Whisper → transcript →
   `VOICE_UTTERANCE` to main. Mascot → _thinking_.
3. **Router** (main): `routeUtterance(text, ctx)`:
   - **stop** → cancel TTS + abort any in-flight `claude -p` turn; mascot → idle.
   - **control** → `permissionManager.{approve,deny,defer}Selected()`; speak a
     short confirmation ("Approved").
   - **resolve** → `interactionBroker.resolve(activeId, choiceId)` (e.g. prep
     yes/no/close); speak confirmation.
   - **converse** → `brain.ask(text)` → `claude -p --resume` → `.result`.
4. **Speak** the result via `VOICE_SPEAK` → renderer TTS. Mascot → _speaking_.
5. **Next turn:** v1 = user taps again; the `claude -p` **session id is kept**,
   so "yes" resolves against the prior question. (v2 keeps the mic open until
   ~2 min idle — additive.)

**Gated actions stay fail-closed:** if a conversational turn proposes a write/
risky action, it surfaces as a `broker.confirm()` → spoken two-turn confirm
("Shall I send it? — say yes or no"); only read-only tools auto-run.

---

## 6. Hybrid router precedence (pure logic)

```
1. utterance matches stop/cancel             → {stop}
2. permissionManager.hasPending()
     "approve|allow|yes|ok"                   → {control, approve}
     "deny|reject|no"                         → {control, deny}
     "later|defer|skip"                       → {control, defer}
3. foxyInteractionChannel.getActive() exists  → match utterance to an option id
     (yes/no/close/…)                         → {resolve, id, choiceId}
4. otherwise                                  → {converse}
```

Ambiguous/no-match while an alert is active → re-ask by voice ("Sorry — approve
or deny?"). No silent guesses on gated actions.

---

## 7. `claude -p` invocation (conversational turn)

```
claude -p "<transcript>" \
  --resume <sessionId?>                # omit on first turn; capture .session_id
  --output-format json \
  --mcp-config <foxy-mcp.json> \       # MERGES with user's Slack/Notion/ADO
  --allowedTools "<read-only allowlist>" \   # see below
  --permission-mode dontAsk \          # read-only set; writes still gated in-app
  --append-system-prompt "<voice system prompt>"
```

- **Allowlist:** reuse the **proven `PREP_READ_TOOLS`** read-only list from
  meeting-prep (Slack/Notion/ADO reads, 0 write tools) **plus `mcp__foxy__*`**
  for the local-data server. Each entry is a literal `mcp__<server>__` prefix
  with a glob only after it (per Claude Code's permission syntax — the server
  segment cannot contain a glob). Exact server prefixes confirmed against the
  live MCP config (see §14 open question).

- **Read-only allowlist** (no write tools — same discipline as meeting-prep
  grounding). Writes never auto-run headlessly; they round-trip through
  `broker.confirm()`.
- **System prompt:** "You are Foxy's voice. Answer in 1–3 spoken sentences. If
  the answer is a list, offer to read it rather than dumping it. Ground answers
  in tool results; say what you couldn't find."
- **Budget guard:** reuse the subscription-usage awareness; coalesce; cap turns.
- Parse `.result` (speak) + `.session_id` (store for `--resume`).

---

## 8. Compliance & safety

- **On-device speech** → no audio/transcript egress (the heavy NHS/UK-GDPR
  obligations are sidestepped). Only the transcript text goes to Claude, same as
  any text Foxy already sends.
- **No meeting transcription / always-listening** in v1 (that's the regulated
  ambient-scribe regime — explicitly deferred).
- **Fail-closed gated actions**, read-only auto-run — unchanged from the bubble.
- **No secrets** in logs; the Foxy MCP server is read-only and reaches the DB
  only through Foxy's localhost HTTP endpoints (single DB owner).
- **Off by default**; lazy/defensive init; cannot destabilise startup.

---

## 9. Dependencies (new)

- `@huggingface/transformers@4.2.0` (Whisper WASM) — **no native build**.
- `@ricky0123/vad-web@0.0.30` (Silero VAD) — **no native build**.
- `@modelcontextprotocol/sdk@1.29.0` — **NEW dep** (not currently in foxy;
  versions validated against npm 2026-06-26).
- **Bundling:** ship the Whisper `base.en` ONNX model + onnxruntime-web `.wasm`
  - Silero `.onnx` in the build output; set `allowRemoteModels=false` for fully
    offline inference. (~150 MB app-size increase — acceptable; the privacy win.)
- **Mic permission:** `session.setPermissionRequestHandler` in `main.ts`,
  granting only `media`.

---

## 10. Mascot / UX

- Toggle indicator + mascot states: _listening_ (mic open), _thinking_
  (transcribing/`claude -p`), _speaking_ (TTS). v1 may reuse existing inputs
  (e.g. `isWorking` for thinking) + a small renderer mic indicator; dedicated
  mascot voice nodes are an optional polish.
- Barge-in: speaking "stop" (or toggling) cancels TTS immediately (Electron AEC
  is unreliable → duck/cancel rather than rely on echo-cancellation).

---

## 11. Build order (within v1 — detailed by writing-plans)

1. IPC `VOICE_*` + settings (`voiceEnabled`, `voiceHotkey`) + mic permission handler.
2. Foxy-data read-only MCP server + a verify harness (queries).
3. `router.ts` + `intents.ts` (pure) + harness.
4. Renderer audio (VAD + Whisper) + TTS, behind the toggle.
5. `brain.ts` (claude -p session/MCP) + `voice-session.ts` channel registration.
6. Wire end-to-end; manual live test; iterate.

---

## 12. Testing strategy

- **Pure logic** (router precedence, intent matching, option-matcher) — Node
  harness against `dist/`, as established.
- **Foxy MCP server** — harness invoking each tool against a seeded temp DB
  (python sqlite3 for ABI-independence where needed).
- **Brain arg-builder** — assert the `claude -p` argv (flags, allowlist) without
  spawning.
- **Audio/STT/TTS** — manual live test (browser/Electron audio can't be unit
  tested headlessly); validate latency + accuracy on real short utterances.

---

## 13. Out of scope / deferred

- **v2 conversational mode** — trigger once, keep mic open until ~2 min idle
  (auto-reopen after Foxy asks a question). Additive: same pipeline, VAD-driven
  turn loop, possibly the Messages API if `claude -p` latency proves too slow.
- **Kokoro-82M TTS** (nicer voice) — phase 2.
- **Native whisper.cpp** — accuracy/throughput upgrade fallback.
- **Wake word** ("Hey Foxy") — off by default per §11.
- **Meeting transcription / ambient scribe** — regulated; separate decision.
- **Cloud STT/TTS** (Azure UK South) — opt-in tier behind DPIA/DPA.

---

## 14. Assumptions & Unknowns

**Assumptions (validated):**

- `claude -p --resume` keeps multi-turn context across separate invocations when
  run from the same working dir. _Validated via current docs._
- `--mcp-config` merges a custom server with the user's existing MCP servers.
  _Validated._
- Transformers.js Whisper runs in the Electron renderer with no native build and
  sub-second on short clips. _Validated via HF docs/benchmarks; **confirm on the
  real machine in step 4**._

**Open questions / validation checkpoints:**

- **Per-turn latency** of `claude -p` with the Foxy MCP + user MCP loaded — is
  tap-to-talk UX acceptable (~1.5–3 s)? _Checkpoint: measure in step 5; if too
  slow, consider `--bare` / keeping a warm session / Messages API for v2._
- **Bundler WASM asset paths** (onnxruntime-web `.wasm`, Silero `.onnx`, Whisper
  ONNX) under the existing esbuild setup — the known #1 friction point.
  _Checkpoint: resolve in step 4 before wiring the full loop._
- **Working directory for `claude -p`** — `--resume` is dir-scoped; pick a stable
  cwd for voice sessions. _Checkpoint: decide in step 5._
- **MCP tool name prefixes** for the user's Slack/Notion/ADO servers (exact
  `mcp__<server>__` names) for the allowlist — confirm against the live config.
- **Mascot voice states** — reuse existing inputs vs add nodes (config change).
  _Decide in step 4; default to reuse for v1._

---

## 15. Risks

- **Latency** (claude -p cold-ish start) — mitigations above; tap-to-talk is
  forgiving.
- **WASM asset bundling** — solve once early (step 4).
- **Electron AEC unreliable** — duck/cancel TTS on capture; assume headset.
- **App size** (+~150 MB for bundled model) — acceptable; could first-run-download
  instead if size matters.
