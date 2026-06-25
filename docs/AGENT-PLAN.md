# Foxy → Headless Personal AI Agent — Plan & Design

Status as of 2026-06-25. Living document. Branch: `foxy-connector`.

Foxy is evolving from a Claude Code mascot/permission overlay into a **headless
personal agent** that monitors connectors (Outlook Calendar, Slack, Jira, ADO,
Notion), reasons with Claude, and surfaces meeting prep, message triage,
note-taking, and gated tool-calling. This doc records what was validated, what
was decided, what's built (and proven), and what's next.

---

## 1. Guiding principles

- **Don't disturb existing features.** Be careful, _not_ walled-off. The agent
  reuses Foxy's existing infrastructure (the local HTTP server, permission
  gate, audit logger, settings, tray, the usage/settings window) rather than
  duplicating it. New code lives under `src/main/agent/` and stays off the
  startup path until explicitly invoked.
- **Verify before claiming.** Every foundation module ships with a Node
  verification proving its behaviour (counts shown per piece below).
- **Reuse what already exists.** Slack/Jira/ADO/Notion are reached through the
  user's existing **Claude MCP** connectors; the LLM is the **Claude CLI on the
  subscription** (`claude -p`), not a new API key. We add only what's genuinely
  missing.

---

## 2. Feasibility verdict (from the connector/API research)

Validated against official docs (Microsoft Learn, api.slack.com,
developer.atlassian.com, developers.notion.com, docs.claude.com).

| Pillar                  | Verdict                                                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Meeting prep**        | Implementable as a polling agent. Hard limits: `findMeetingTimes` is delegated-only (no headless slot-suggestion → use `getSchedule`); no first-class "@mention of me" on Jira/ADO/Slack (scope to assignee/reviewer/reporter).                                                      |
| **Slack triage**        | Feasible **only with a user token (xoxp)** — the wired Slack MCP already is one. No "notifications" API, no @mention-of-user event; 2025 rate clamp (1 req/min for non-Marketplace). Realtime would need a Socket Mode sidecar; polling otherwise.                                   |
| **Note-taker**          | Capture premise was **false**: a headless agent cannot trigger a Notion AI meeting note. Re-scoped to **human/desktop records → agent retrieves** via Notion API (`notion-query-meeting-notes` + `notion-fetch include_transcript`). LLM extraction of actions/decisions then works. |
| **Tool-calling**        | Mostly the existing MCP tools + Foxy's permission gate (must be made fail-closed for writes). Heavy overlap with Claude Code. Mismatches: ADO has no atomic "PR review"; no "deploy to env" API (only run-pipeline + approve gated stage).                                           |
| **Safety/architecture** | Gate + audit primitives exist and are strong reuse — but default fail-OPEN and the audit log lacks redaction; both must change before write/destructive actions.                                                                                                                     |
| **Data model**          | Hybrid: local-first **SQLite** source of truth + Notion as a one-way human mirror. (The spec's "Notion as the audit store" is unworkable: ~3 req/s, no transactions, 10k pagination cap.)                                                                                            |

---

## 3. Connector strategy & coverage

| Need                                | Source                                     | Admin needed?                                                                                                       | State                                        |
| ----------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Calendar (prep, triggers)           | **MS Graph** `Calendars.Read` (delegated)  | Consent only (read needs no admin per-permission, but DrDoctor tenant disables user-consent → admin grant required) | read pipeline built; live blocked on consent |
| Transcripts                         | **Notion MCP** (human records the meeting) | No                                                                                                                  | strategy decided, not built                  |
| Slack / Jira / ADO / Notion actions | **Existing Claude MCP**                    | No                                                                                                                  | available; agent wiring not built            |
| LLM reasoning                       | **`claude -p`** (subscription)             | No                                                                                                                  | not built                                    |

**Auth model decision (MS Graph): delegated, not app-only.** Foxy is a desktop
app; app-only would put a tenant-powerful secret on a laptop and require
all-mailbox `Calendars.Read` + an Exchange application-access-policy — wrong fit
and _more_ admin work. Delegated + `offline_access` = one interactive sign-in,
then silent refresh. (App-only would only be right if the agent moves to a
trusted server.)

---

## 4. Architecture

```
Connectors (MS Graph · MCP: Slack/Jira/ADO/Notion)
      │  fetch (delta/poll; localhost can't receive internet webhooks)
      ▼
Local-first store (SQLite, WAL) ── source of truth: dedup, idempotency,
      │                              sync cursors, audit, tasks/meetings
      ▼
AI layer (claude -p, subscription) ── extract / classify / draft (structured JSON)
      │
      ▼
Presentation + gate (reuses Foxy) ── notch speech-bubble Allow/Deny,
      │                                notification-store, tray, settings window
      ▼
Execution ── MCP tool calls, gated fail-closed; one-way mirror to Notion;
             append-only redacted audit_log
```

Scheduler shapes: `interval` (polls), `once` (T-10 meeting prep),
`daily` (EOD digest). Realtime for a desktop app is **polling/delta**, not
webhooks (the loopback server can't receive internet callbacks).

---

## 5. Data model (migration 0001)

Local SQLite (`foxy-agent.db`). 13 domain tables + `schema_migrations`:

- `contacts` + `meeting_attendees` — normalized (canonical email join key)
- `meetings`, `decisions` (+ `decision_contacts`), `tasks` (dedup hash,
  idempotency key, recurrence)
- `external_links` — maps any local entity → its Jira/ADO/Slack/Graph/Notion id
  (the dedup key **and** round-trip pointer)
- `oauth_tokens` — **metadata only**; token values are encrypted via OS keychain
  (`safeStorage`), referenced by `secret_ref`
- `processed_events` (redelivery dedup), `sync_state` (cursors),
  `subscriptions` (webhook lifecycle), `sync_outbox` (one-way Notion mirror)
- `audit_log` — append-only, queryable, redacted, with approver + cost columns

---

## 6. Built & verified (foundation)

All under `src/main/agent/`, imported by nothing on the startup path.

| Module                                  | What                                                                                 | Verified                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `db/`                                   | SQLite schema + versioned migration runner (WAL, FK, idempotent)                     | ✅ 14 tables, 8 indices, idempotent re-run, FK enforced                                    |
| `secrets/`                              | Encrypted token store; `safeStorage`; fail-closed                                    | ✅ 12/12 — no token in DB bytes, fail-closed when encryption unavailable                   |
| `scheduler/`                            | Agent-loop engine (interval/once/daily); clock-injected                              | ✅ 21/21 — cadence, catch-up, overlap guard, error isolation                               |
| `auth/`                                 | MS Graph OAuth (PKCE, exchange, refresh, silent provider, coordinator-based sign-in) | ✅ — PKCE, token math, silent refresh, state/CSRF guard, full sign-in with stubbed browser |
| `connectors/calendar/`                  | Graph read client (injectable fetch/token) + parse + idempotent ingest               | ✅ 17/17 — pagination, UTC parse, contact dedup, full idempotency                          |
| `connector-service.ts` + Connectors tab | Settings-window tab, IPC, lazy/defensive main-process service                        | ✅ build-verified; OAuth-via-existing-server 11/11 (existing routes intact)                |

**Integration decisions proven along the way:** OAuth redirect rides the
**existing** hook server (no separate port); `better-sqlite3` rebuilt for the
Electron ABI (`npm run rebuild`); native module is lazy-`require`d only on a
connector action (startup never loads it).

---

## 7. The one open gate

**Live calendar sign-in is blocked on DrDoctor admin consent for
`Calendars.Read`.** Tenant disables user self-consent, so the new scope routes
to the admin-approval workflow (the SSO scopes already show "Granted").
Action: IT clicks **Grant admin consent for DrDoctor** on the Cadence Portal
app (redirect URI registered under **Mobile and desktop applications** as
`http://localhost/oauth/callback`; "Allow public client flows" = Yes).

Once consent lands → **one live Connect** to confirm a meeting flows into
`meetings`/`contacts`. That single round-trip de-risks everything above it.

---

## 8. Roadmap (after the live read is proven)

Ordered by dependency. Effort is relative; not dated commitments. **Every item
is built voice-ready (§11): route user-facing output/decisions through the
InteractionBroker and emit a `speakable` form — never touch the GUI directly.**

0. **InteractionBroker + seams** (do first — see §11) — `present/ask/confirm`
   resolved via registered channels (notch today, voice later); `speakable`
   field; IntentResolver; agent→user notification entry point. The roadmap
   below assumes these exist.
1. **Calendar sync job** — register `syncCalendar` on the scheduler behind an
   off-by-default setting; lazy/defensive `init()`. Emits a `ChangeSummary` +
   `speakable` ("Your 3pm with Priya moved to 3:30") via the broker. (Small.)
2. **LLM-invocation layer** — returns one shape `{structured, speakable,
displayMarkdown?, confidence?}`. Batch/extraction can use `claude -p`
   (subscription); the **realtime voice path needs the Messages API SSE** (§11).
   Budget guard (subscription usage = the 5-hour block Foxy already tracks).
3. **Meeting prep** ✅ _(done)_ — T-10 scan generates a grounded brief
   (read-only Slack/Notion/ADO) and runs the **before→after alert flow** on the
   Foxy bubble (same surface as permissions): `broker.confirm()` "prepare a
   briefing?" (Yes/No, fail-closed to skip) → on Yes, persist the `.md` + lean
   DB ref → `broker.ask()` "ready" alert with summary + file link + Close.
   Outcomes recorded in `meeting_preps.status` (prepped/skipped/failed) so a
   meeting is never re-prompted. _Follow-up:_ **reschedule-aware re-prep** —
   `getHandledMeetingIds` keys on `meeting_id` only, so a handled meeting moved
   to a new time isn't re-prepped; re-prep when current `start_at` differs from
   the stored `meeting_at` (keep `skipped` permanent).
4. **Note-taker** — retrieve the Notion transcript post-meeting → extract
   actions/decisions/questions → write to SQLite (mirror to Notion) → reminders.
   Store full note; emit a short `speakable` confirmation.
5. **Slack triage** — user-token, batched (rate clamp); decisions via
   `broker.ask(...options)`; draft-then-gated-send in Arul's voice.
6. **Tool-calling** — every gated call routes through `broker.confirm()`/
   `ask()` (backed by `permission-manager`'s queue + selection verbs), **made
   fail-closed**; approver identity + audit redaction; `speakable` + risk class
   per request.

---

## 9. Decisions log

- **Local-first SQLite** as source of truth; Notion = one-way human mirror.
- **Reuse the existing HTTP server** for the OAuth redirect — no separate port.
- **`claude -p` on the subscription** for reasoning — not a new API key.
- **Reuse existing MCP** for Slack/Jira/ADO/Notion — no hand-rolled API clients.
- **Delegated MS Graph auth** for the desktop app — not app-only.
- **Transcription = human records in Notion, agent retrieves** — the
  agent-triggered-Notion-note premise was false; the Graph transcript scope was
  dropped to avoid an extra admin-consent ask.
- **Writes fail closed**, reads fail open; the notch Allow/Deny is the gate.
- **Channel-agnostic interaction** — user-facing output/decisions go through an
  InteractionBroker, not the GUI directly, so voice (§11) layers on without
  rework.

---

## 10. Risks

- **Tenant governance** (consent, Conditional Access re-auth frequency) gates
  MS Graph — outside our code.
- **Slack 2025 rate clamp** — design for batched digests, not per-message polls;
  an internal/Marketplace app or a Socket Mode sidecar lifts it.
- **Subscription usage** — frequent `claude -p` runs consume the 5-hour block;
  the loop must be event/calendar-triggered and coalesced.
- **Co-work hooks don't reach Foxy** (separate working dir + sandbox) — a
  platform limitation, not fixable from Foxy's localhost-HTTP model.

---

## 11. Voice (Phase 2 direction): Headless Personal AI _voice_ agent

Goal: Foxy speaks to the user and the user speaks to Foxy, and **all the
existing actions/workflows work through either channel** (voice or notch).

### Forced architecture: STT → Claude → TTS cascade

Claude is **text-only** — no Anthropic speech endpoint (its app "voice mode" is
ElevenLabs TTS over the text model, not in the API). Speech-to-speech "Realtime"
APIs (OpenAI Realtime, Gemini Live, Azure VoiceLive) **cannot host Claude** as
the LLM. So keeping Claude means a streaming cascade:
`mic → wake/VAD → STT → Claude → TTS → speaker`.

### "Offline" means the SPEECH LAYER, not the brain

The on-device path makes **STT + TTS + wake/VAD** run locally with no network —
**audio never leaves the machine** (the compliance win). It does **not** make
Foxy fully offline: **Claude (the brain) and the connectors still need the
internet.** Only _text_ crosses the wire (transcript → Claude), never the voice.
Data flow: `audio → [all local] → text → Claude (cloud) → text → [all local] →
speech`. A genuinely fully-offline Foxy would require swapping Claude for a
local model (e.g. the corelm/LayerdLLM runtime) — a quality trade-off, a
separate decision, not the default.

### Both tiers, switchable: pluggable STT/TTS providers

Decision: ship **on-device by default AND cloud as an opt-in**, switchable at
runtime — so "use cloud later" is a setting flip, not a rewrite. Model each
speech layer as an interface (`SttProvider`, `TtsProvider`) with multiple
implementations selected by a setting — the same dependency-injection pattern
already used for `createAccessTokenProvider` / `GraphFetch` / `Clock` /
`Encryptor`:

- `SttProvider`: `WhisperLocalStt` (default) · `AzureStt` (opt-in, UK South)
- `TtsProvider`: `KokoroLocalTts` (default) · `SapiTts` (fallback) · `AzureTts`
  (opt-in, UK South)
- selection via settings (`voiceSttProvider` / `voiceTtsProvider`), defaulting
  to local; cloud providers gated behind the DPIA/consent flags.

The VoiceSession (and the rest of the agent) depend on the _interface_, never a
concrete engine — so adding/switching a provider touches one factory, nothing
downstream.

### Recommended stack (healthcare-safe, on-device default)

| Layer      | Default (on-device)                                 | Optional (admin opt-in)                      |
| ---------- | --------------------------------------------------- | -------------------------------------------- |
| Capture    | **Push-to-talk** (mascot/hotkey)                    | "Hey Foxy" always-listening (off by default) |
| Wake / VAD | Porcupine + Silero VAD (local)                      | —                                            |
| STT        | **whisper.cpp** (small.en/medium.en), model bundled | Azure Speech, UK South (DPA + DPIA first)    |
| LLM        | Claude                                              | —                                            |
| TTS        | **Kokoro-82M** (local); Windows SAPI fallback       | Azure Neural TTS UK South (DPIA first)       |

On-device default → no audio/transcript egress, which sidesteps the heaviest
UK GDPR / NHS DSPT obligations.

### Blockers / decisions specific to voice

- **Compliance is the gate, not the tech.** NHS ambient-scribe guidance treats
  audio, transcripts AND generated outputs as confidential patient info. Cloud
  STT/TTS ⇒ DPIA + signed DPA + UK residency. If the agent **summarizes** a
  captured meeting (not verbatim), it likely becomes a **medical device** (MHRA
  Class 1 + DCB0129/0160). → Default **push-to-talk + on-device + NO
  meeting-transcription/always-listening by default.** The product-defining
  decision: **single-user command capture** (low risk) vs **meeting
  transcription** (full ambient-scribe regime).
- **Realtime path needs the Messages API, not `claude -p`.** A conversational
  (<1.5s) turn needs token streaming; `claude -p --output-format stream-json`
  is block-buffered when piped (confirmed bug) + has per-turn cold start. So the
  live voice loop uses the **Anthropic Messages API (SSE)** — which means an API
  key (or Bedrock EU / Vertex EU for UK residency + BAA), i.e. **per-token cost +
  a new compliance path**, distinct from the subscription CLI used for batch
  work. Push-to-talk "assistant" UX (2–4s) could tolerate the CLI; natural
  back-and-forth cannot.
- **Electron quirks:** `getUserMedia` echo-cancellation is broken in Electron →
  barge-in needs headphones / TTS-ducking / native AEC; mic needs an explicit
  `session.setPermissionRequestHandler` in `main.ts`; STT/TTS native modules
  need the Electron-ABI rebuild (same pattern as `better-sqlite3`).
- **The Allow/Deny gate becomes a 2nd spoken round-trip** — design gated actions
  as an explicit two-turn confirmation (with barge-in to cancel); only read-only
  actions auto-execute mid-turn (with a spoken "one moment" filler).

### Seams to add NOW so voice layers on without rework

1. **InteractionBroker** (`src/main/interaction/`) — `present(msg)` /
   `ask(question, options): Promise<choiceId>` / `confirm(): Promise<boolean>`.
   Each call is an `InteractionRequest {id, kind, visual, speakable, risk}`
   routed to registered **channels** (NotchChannel today, VoiceChannel later);
   any channel calls `broker.resolve(id, choice)`. `permission-manager` keeps
   its queue/dedup/history but its resolve becomes a `confirm()` body. _The
   load-bearing seam — a spoken "approve" then equals a button click._
2. **`speakable` field** on `NotificationItem` + `PendingPermission`, populated
   at the source (a `toSpeakable(event)` helper) — TTS-friendly, distinct from
   the visual text.
3. **IntentResolver** (`src/main/intent/`) — utterance → intent enum
   (`approve|deny|defer|next|whatsNext|…`) dispatched onto the **existing**
   `approveSelected()/denySelected()/deferSelected()` verbs.
4. **Reserve the plug point** — a `VOICE_*` block in `ipc-channels.ts`
   (`VOICE_SESSION_START/STOP`, `VOICE_UTTERANCE`, `VOICE_SPEAK`, `VOICE_STATE`)
   and a future `src/main/agent/voice/` `VoiceSession` that registers as an
   InteractionChannel — same lazy / no-import-side-effect discipline as the rest
   of the agent tree.
5. **Agent→user notification entry point** — `notificationStore.addItem({…,
speakable})` so scheduler-driven features (meeting prep, digest, triage) can
   surface/ask through the broker, not only Claude-Code hook events.

These are small, additive, and have no behavioral effect until a VoiceChannel is
registered — but building the roadmap on them means voice is "register one more
channel," not a rewrite.
