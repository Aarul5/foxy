# Foxy Agent (headless connector agent)

This tree is the **new** headless personal-agent capability (Outlook calendar
prep, message triage, note-taking, tool-calling). It is built **additively**:

> **Isolation guarantee:** nothing under `src/main/agent/` is imported by
> Foxy's existing runtime (`main.ts`, tray, mascot, hook server, permission
> manager, usage tracking). Modules here have **no side effects on import** —
> no DB is opened, no network call is made, no scheduler starts — until an
> explicit `init` function is called. Until that wiring exists, the existing
> Foxy mascot/permission features are completely unaffected.

## Layout

- `db/` — local-first SQLite datastore (the agent's source of truth).
  - `migrations.ts` — ordered, immutable schema migrations (epoch-ms timestamps).
  - `migrate.ts` — versioned runner (WAL, FK on, transactional, idempotent).
  - `database.ts` — `openAgentDb(path)` — opens + migrates; no import side effects.
  - `index.ts` — public API.

## Datastore design (why local-first)

SQLite (`better-sqlite3`, WAL) is the single source of truth: ACID,
strongly-consistent (read-your-writes for the agent's dedup/idempotency
checks), queryable, and fast for the high-frequency audit log. Notion / Jira /
ADO / Slack are **downstream mirrors** reached via connectors, never the
authoritative store. Secrets (OAuth tokens) are **not** stored here — only
metadata; the token values live in the OS keychain / Electron `safeStorage`,
referenced by `oauth_tokens.secret_ref`.

The DB file (`foxy-agent.db`) is separate from Foxy's existing JSON state files.
