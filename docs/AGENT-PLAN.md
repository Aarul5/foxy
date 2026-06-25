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

Ordered by dependency. Effort is relative; not dated commitments.

1. **Calendar sync job** — register `syncCalendar` on the scheduler behind an
   off-by-default setting; lazy/defensive `init()`. (Small — plumbing.)
2. **LLM-invocation layer** — a thin `claude -p --output-format json
--json-schema` wrapper + budget guard (subscription usage = the 5-hour block
   Foxy already tracks; coalesce, don't poll-spam).
3. **Meeting prep** — at T-10, enrich attendees from Jira/ADO MCP, surface
   open tickets/PRs + relevant Slack threads, DM a summary. Nudge "start the
   Notion note" at T-0.
4. **Note-taker** — retrieve the Notion transcript post-meeting → extract
   actions/decisions/questions → write to SQLite (mirror to Notion) → reminders.
5. **Slack triage** — user-token, batched (rate clamp); draft-then-gated-send
   in Arul's voice.
6. **Tool-calling** — writes routed through the permission gate, **made
   fail-closed**; approver identity + audit redaction added.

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
