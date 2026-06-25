// Foxy Agent — SQLite schema migrations.
//
// Each migration is an immutable, ordered SQL step. Never edit a migration
// that has shipped; add a new one. Timestamps are UTC epoch-milliseconds
// (INTEGER), matching Foxy's existing Date.now() convention.
//
// This schema is the local-first SOURCE OF TRUTH for the headless agent:
// strongly-consistent, queryable, idempotent. Notion/Jira/ADO/Slack are
// downstream mirrors reached via connectors — never the authoritative store.

export interface Migration {
  version: number;
  name: string;
  up: string;
}

const INIT_SQL = `
-- People, canonicalised by lowercased email (the cross-connector join key).
CREATE TABLE contacts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  email        TEXT NOT NULL UNIQUE,
  display_name TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

-- Meetings (from MS Graph calendar). transcript is a READ-ONLY mirror pulled
-- from Notion/Graph/Whisper — the agent never authors it.
CREATE TABLE meetings (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  title                TEXT,
  start_at             INTEGER,
  end_at               INTEGER,
  organizer_contact_id INTEGER REFERENCES contacts(id),
  original_timezone    TEXT,
  online_join_url      TEXT,
  agenda               TEXT,
  summary              TEXT,
  transcript           TEXT,
  transcript_source    TEXT,
  status               TEXT NOT NULL DEFAULT 'scheduled',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX idx_meetings_start_at ON meetings(start_at);

-- Attendees: normalized junction (replaces an un-queryable attendees array).
CREATE TABLE meeting_attendees (
  meeting_id         INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  contact_id         INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  role               TEXT,
  response_status    TEXT,
  attendance_seconds INTEGER,
  joined_at          INTEGER,
  left_at            INTEGER,
  PRIMARY KEY (meeting_id, contact_id)
);

-- Decisions extracted from meetings. Carries provenance + extraction confidence
-- because the agent acts on these and they must be auditable.
CREATE TABLE decisions (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id             INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
  title                  TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'proposed',
  decided_at             INTEGER,
  supersedes_decision_id INTEGER REFERENCES decisions(id),
  context                TEXT,
  impact                 TEXT,
  source_quote           TEXT,
  extraction_confidence  REAL,
  extracted_by           TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);

CREATE TABLE decision_contacts (
  decision_id INTEGER NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
  contact_id  INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  PRIMARY KEY (decision_id, contact_id)
);

-- Tasks. dedup_hash = SHA-256 canonical for cross-source dedup;
-- last_action_idempotency_key guards retried create/update against duplicates.
CREATE TABLE tasks (
  id                          INTEGER PRIMARY KEY AUTOINCREMENT,
  title                       TEXT NOT NULL,
  description                 TEXT,
  assignee_contact_id         INTEGER REFERENCES contacts(id),
  status                      TEXT NOT NULL DEFAULT 'open',
  priority                    TEXT NOT NULL DEFAULT 'medium',
  due_at                      INTEGER,
  source_meeting_id           INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
  source_decision_id          INTEGER REFERENCES decisions(id) ON DELETE SET NULL,
  dedup_hash                  TEXT,
  last_action_idempotency_key TEXT,
  recurrence_rule             TEXT,
  next_fire_at                INTEGER,
  created_at                  INTEGER NOT NULL,
  updated_at                  INTEGER NOT NULL,
  completed_at                INTEGER
);
CREATE INDEX idx_tasks_status_due ON tasks(status, due_at);
CREATE INDEX idx_tasks_dedup ON tasks(dedup_hash);

-- Maps any local entity to its representation in each external system.
-- This is BOTH the dedup key and the round-trip pointer for sync.
CREATE TABLE external_links (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type     TEXT NOT NULL,
  entity_id       INTEGER NOT NULL,
  connector       TEXT NOT NULL,
  external_system TEXT NOT NULL,
  external_id     TEXT NOT NULL,
  external_url    TEXT,
  external_etag   TEXT,
  last_synced_at  INTEGER,
  created_at      INTEGER NOT NULL,
  UNIQUE (connector, external_system, external_id)
);
CREATE INDEX idx_external_links_entity ON external_links(entity_type, entity_id);

-- OAuth token METADATA ONLY. The actual access/refresh tokens live encrypted
-- in the OS keychain / Electron safeStorage, referenced by secret_ref.
-- NEVER store a token value in this table.
CREATE TABLE oauth_tokens (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  connector          TEXT NOT NULL,
  account            TEXT NOT NULL,
  scopes             TEXT,
  expires_at         INTEGER,
  refresh_expires_at INTEGER,
  status             TEXT NOT NULL DEFAULT 'active',
  secret_ref         TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  UNIQUE (connector, account)
);

-- Idempotency: swallow event redeliveries (Slack/Graph redeliver) and dedup.
CREATE TABLE processed_events (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  source            TEXT NOT NULL,
  external_event_id TEXT NOT NULL,
  dedup_hash        TEXT,
  processed_at      INTEGER NOT NULL,
  UNIQUE (source, external_event_id)
);

-- Per-connector poll cursors / delta tokens / watermarks.
CREATE TABLE sync_state (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  connector         TEXT NOT NULL,
  resource          TEXT NOT NULL,
  cursor            TEXT,
  last_full_sync_at INTEGER,
  last_delta_at     INTEGER,
  updated_at        INTEGER NOT NULL,
  UNIQUE (connector, resource)
);

-- Webhook/subscription lifecycle so a renewer can refresh before expiry
-- (Graph subscriptions expire 1-7d, Jira webhooks 30d). Missed renewal = data loss.
CREATE TABLE subscriptions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  connector       TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  resource        TEXT NOT NULL,
  expires_at      INTEGER,
  lifecycle_url   TEXT,
  status          TEXT NOT NULL DEFAULT 'active',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (connector, subscription_id)
);
CREATE INDEX idx_subscriptions_expiry ON subscriptions(status, expires_at);

-- One-way local -> external mirror queue (e.g. push human-facing rows to
-- Notion), honouring rate limits + Retry-After + 409-retry in the worker.
CREATE TABLE sync_outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  op              TEXT NOT NULL,
  entity_type     TEXT NOT NULL,
  entity_id       INTEGER NOT NULL,
  connector       TEXT NOT NULL,
  payload         TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_error      TEXT,
  idempotency_key TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_outbox_ready ON sync_outbox(status, next_attempt_at);

-- Append-only, queryable, REDACTED action log. Authoritative (the flat-file
-- audit-logger stays as a human tail). approved_by + actor make the trail
-- enforce that a human approved destructive actions; cost columns enable a
-- budget guard over metered transcript/LLM calls.
CREATE TABLE audit_log (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at       INTEGER NOT NULL,
  actor             TEXT,
  action            TEXT NOT NULL,
  target_type       TEXT,
  target_id         TEXT,
  connector         TEXT,
  risk_class        TEXT,
  request_status    TEXT,
  approved_by       TEXT,
  cost_usd          REAL,
  content_minutes   REAL,
  billed            INTEGER NOT NULL DEFAULT 0,
  redaction_applied INTEGER NOT NULL DEFAULT 0,
  detail            TEXT,
  error_message     TEXT
);
CREATE INDEX idx_audit_occurred ON audit_log(occurred_at);
CREATE INDEX idx_audit_billed ON audit_log(billed, occurred_at);
`;

// A prep is persisted as an .md file on disk; the DB keeps only a lean
// reference row (path + meeting id + topic + time + confidence). One per meeting.
const MEETING_PREPS_SQL = `
CREATE TABLE meeting_preps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  title      TEXT,
  meeting_at INTEGER,
  file_path  TEXT NOT NULL,
  confidence TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (meeting_id)
);
CREATE INDEX idx_meeting_preps_meeting ON meeting_preps(meeting_id);
`;

// A meeting_preps row now records the OUTCOME of the before-prep prompt:
// 'prepped' (a brief was generated → file_path points at the .md) or 'skipped'
// (user declined / let the prompt lapse → file_path is empty). Both count as
// "handled" so the periodic scan never re-asks about the same meeting.
const MEETING_PREPS_STATUS_SQL = `
ALTER TABLE meeting_preps ADD COLUMN status TEXT NOT NULL DEFAULT 'prepped';
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "init", up: INIT_SQL },
  { version: 2, name: "meeting_preps", up: MEETING_PREPS_SQL },
  { version: 3, name: "meeting_preps_status", up: MEETING_PREPS_STATUS_SQL },
];
