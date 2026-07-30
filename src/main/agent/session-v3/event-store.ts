import { createHash } from "crypto";
import type Database from "better-sqlite3";
import {
  SESSION_EVENT_SCHEMA_VERSION,
  canonicalSessionJson,
  validateNewSessionEvent,
  validateStoredSessionEvent,
  type NewSessionEvent,
  type StoredSessionEvent,
} from "./events";

export const EFFECT_STATES = [
  "requested",
  "running",
  "cancel_requested",
  "succeeded",
  "failed",
  "canceled",
  "unknown",
] as const;

export type EffectState = (typeof EFFECT_STATES)[number];
export type TerminalEffectState = Extract<
  EffectState,
  "succeeded" | "failed" | "canceled" | "unknown"
>;

export interface CreateSessionRecord {
  id: string;
  policySnapshotId?: string;
  projectorVersion: string;
  createdAt: number;
}

export interface StoredSession {
  id: string;
  schemaVersion: number;
  lifecycle: string;
  policySnapshotId: string | null;
  lastOffset: number;
  projectorVersion: string;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
}

export interface NewEffectIntent {
  effectId: string;
  turnId?: string;
  generationId?: number;
  kind: string;
  inputHash: string;
  deadlineAt: number;
}

export interface StoredEffect {
  effectId: string;
  sessionId: string;
  turnId: string | null;
  generationId: number | null;
  kind: string;
  state: EffectState;
  inputHash: string;
  deadlineAt: number;
  startedAt: number | null;
  cancelRequestedAt: number | null;
  finishedAt: number | null;
  outcomeCategory: string | null;
  resultRef: string | null;
  updatedAt: number;
}

export interface AppendResult {
  events: StoredSessionEvent[];
  effects: StoredEffect[];
  deduplicated: boolean;
  lastOffset: number;
}

export interface SessionSnapshot {
  sessionId: string;
  throughOffset: number;
  projectorVersion: string;
  state: unknown;
  stateHash: string;
  createdAt: number;
}

export interface FinishEffectInput {
  effectId: string;
  state: TerminalEffectState;
  finishedAt: number;
  outcomeCategory: string;
  resultRef?: string;
}

export interface SessionEventStore {
  createSession(input: CreateSessionRecord): Promise<StoredSession>;
  getSession(sessionId: string): Promise<StoredSession | null>;
  append(
    sessionId: string,
    expectedOffset: number,
    events: NewSessionEvent[],
    effects?: NewEffectIntent[],
  ): Promise<AppendResult>;
  read(
    sessionId: string,
    afterOffset?: number,
    limit?: number,
  ): AsyncIterable<StoredSessionEvent>;
  readByCausation(
    sessionId: string,
    causationId: string,
  ): Promise<StoredSessionEvent[]>;
  saveSnapshot(snapshot: SessionSnapshot): Promise<void>;
  loadLatestSnapshot(
    sessionId: string,
    projectorVersion: string,
  ): Promise<SessionSnapshot | null>;
  upgradeProjectorVersion(
    sessionId: string,
    expectedVersion: string,
    nextVersion: string,
    updatedAt: number,
  ): Promise<StoredSession>;
  listRecoverableSessions(): Promise<StoredSession[]>;
  listNonterminalEffects(sessionId: string): Promise<StoredEffect[]>;
  markEffectStarted(effectId: string, startedAt: number): Promise<StoredEffect>;
  requestEffectCancellation(
    effectId: string,
    requestedAt: number,
  ): Promise<StoredEffect>;
  finishEffect(input: FinishEffectInput): Promise<StoredEffect>;
}

export interface SqliteSessionEventStoreOptions {
  onIntegrityIssue?: (issue: {
    kind: "snapshot_hash_mismatch";
    sessionId: string;
    throughOffset: number;
  }) => void;
}

export class OptimisticConcurrencyError extends Error {
  constructor(
    readonly expectedOffset: number,
    readonly actualOffset: number,
  ) {
    super(
      `V3 session offset mismatch: expected ${expectedOffset}, actual ${actualOffset}`,
    );
    this.name = "OptimisticConcurrencyError";
  }
}

export class IdempotencyConflictError extends Error {
  constructor(readonly idempotencyKey: string) {
    super(`V3 session idempotency conflict: ${idempotencyKey}`);
    this.name = "IdempotencyConflictError";
  }
}

export class EffectTransitionError extends Error {
  constructor(
    readonly effectId: string,
    readonly from: EffectState,
    readonly to: EffectState,
  ) {
    super(`Invalid V3 effect transition ${effectId}: ${from} -> ${to}`);
    this.name = "EffectTransitionError";
  }
}

type EventRow = {
  event_id: string;
  session_id: string;
  session_offset: number;
  schema_version: number;
  kind: string;
  idempotency_key: string;
  trace_id: string;
  causation_id: string | null;
  correlation_id: string | null;
  turn_id: string | null;
  generation_id: number | null;
  utterance_id: string | null;
  action_transaction_id: string | null;
  actor: string;
  policy_version: string;
  privacy_class: string;
  monotonic_ms: number;
  occurred_at: number;
  payload_json: string;
  payload_hash: string;
};

type EffectRow = {
  effect_id: string;
  session_id: string;
  turn_id: string | null;
  generation_id: number | null;
  kind: string;
  state: EffectState;
  input_hash: string;
  deadline_at: number;
  started_at: number | null;
  cancel_requested_at: number | null;
  finished_at: number | null;
  outcome_category: string | null;
  result_ref: string | null;
  updated_at: number;
};

type SessionRow = {
  id: string;
  schema_version: number;
  lifecycle: string;
  policy_snapshot_id: string | null;
  last_offset: number;
  projector_version: string;
  created_at: number;
  updated_at: number;
  ended_at: number | null;
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EFFECT_STATE_SET = new Set<string>(EFFECT_STATES);

export class SqliteSessionEventStore implements SessionEventStore {
  constructor(
    private readonly db: Database.Database,
    private readonly options: SqliteSessionEventStoreOptions = {},
  ) {}

  async createSession(input: CreateSessionRecord): Promise<StoredSession> {
    assertIdentifier(input.id, "session id");
    assertIdentifier(input.projectorVersion, "projector version");
    assertOptionalIdentifier(input.policySnapshotId, "policy snapshot id");
    assertEpoch(input.createdAt, "createdAt");
    const existing = this.selectSession(input.id);
    if (existing) {
      if (
        existing.schemaVersion !== SESSION_EVENT_SCHEMA_VERSION ||
        existing.projectorVersion !== input.projectorVersion ||
        existing.policySnapshotId !== (input.policySnapshotId ?? null)
      ) {
        throw new Error("Conflicting V3 session create");
      }
      return existing;
    }
    this.db
      .prepare(
        `INSERT INTO agent_sessions (
          id, schema_version, lifecycle, policy_snapshot_id, last_offset,
          projector_version, created_at, updated_at
        ) VALUES (?, ?, 'new', ?, 0, ?, ?, ?)`,
      )
      .run(
        input.id,
        SESSION_EVENT_SCHEMA_VERSION,
        input.policySnapshotId ?? null,
        input.projectorVersion,
        input.createdAt,
        input.createdAt,
      );
    return this.requireSession(input.id);
  }

  async getSession(sessionId: string): Promise<StoredSession | null> {
    assertIdentifier(sessionId, "session id");
    return this.selectSession(sessionId);
  }

  async append(
    sessionId: string,
    expectedOffset: number,
    events: NewSessionEvent[],
    effects: NewEffectIntent[] = [],
  ): Promise<AppendResult> {
    assertIdentifier(sessionId, "session id");
    assertNonNegativeInteger(expectedOffset, "expectedOffset");
    if (events.length < 1) {
      throw new Error("V3 append requires at least one event");
    }
    if (events.length > 128 || effects.length > 128) {
      throw new Error("V3 append batch exceeds limit");
    }
    const eventKeys = new Set<string>();
    const eventIds = new Set<string>();
    for (const event of events) {
      validateNewSessionEvent(event);
      if (event.sessionId !== sessionId) {
        throw new Error("V3 append event belongs to another session");
      }
      if (eventKeys.has(event.idempotencyKey)) {
        throw new IdempotencyConflictError(event.idempotencyKey);
      }
      eventKeys.add(event.idempotencyKey);
      if (eventIds.has(event.eventId)) {
        throw new IdempotencyConflictError(event.eventId);
      }
      eventIds.add(event.eventId);
    }
    const effectIds = new Set<string>();
    for (const effect of effects) {
      validateEffectIntent(effect);
      if (effectIds.has(effect.effectId)) {
        throw new IdempotencyConflictError(effect.effectId);
      }
      effectIds.add(effect.effectId);
    }

    const transaction = this.db.transaction((): AppendResult => {
      const session = this.requireSession(sessionId);
      const duplicateEvents = events.map((event) =>
        this.selectEventByIdempotency(sessionId, event.idempotencyKey),
      );
      const duplicateCount = duplicateEvents.filter(Boolean).length;
      if (duplicateCount > 0) {
        if (duplicateCount !== events.length) {
          const partialIndex = duplicateEvents.findIndex((item) => !item);
          throw new IdempotencyConflictError(
            events[partialIndex].idempotencyKey,
          );
        }
        const storedEvents = duplicateEvents.map((row, index) => {
          const stored = eventFromRow(row as EventRow);
          assertDuplicateEventMatches(events[index], stored);
          return stored;
        });
        const storedEffects = effects.map((effect) => {
          const stored = this.selectEffect(effect.effectId);
          if (
            !stored ||
            stored.sessionId !== sessionId ||
            stored.kind !== effect.kind ||
            stored.inputHash !== effect.inputHash ||
            stored.turnId !== (effect.turnId ?? null) ||
            stored.generationId !== (effect.generationId ?? null)
          ) {
            throw new IdempotencyConflictError(effect.effectId);
          }
          return stored;
        });
        return {
          events: storedEvents,
          effects: storedEffects,
          deduplicated: true,
          lastOffset: session.lastOffset,
        };
      }
      if (session.lastOffset !== expectedOffset) {
        throw new OptimisticConcurrencyError(
          expectedOffset,
          session.lastOffset,
        );
      }
      const previousMonotonicMs = this.selectLastMonotonicMs(sessionId);
      let batchMonotonicMs = previousMonotonicMs;
      for (const event of events) {
        if (event.monotonicMs < batchMonotonicMs) {
          throw new Error("V3 session event monotonic time regressed");
        }
        batchMonotonicMs = event.monotonicMs;
      }
      for (const effect of effects) {
        if (this.selectEffect(effect.effectId)) {
          throw new IdempotencyConflictError(effect.effectId);
        }
      }

      const insertEvent = this.db.prepare(
        `INSERT INTO session_events (
          event_id, session_id, session_offset, schema_version, kind,
          idempotency_key, trace_id, causation_id, correlation_id, turn_id,
          generation_id, utterance_id, action_transaction_id, actor,
          policy_version, privacy_class, monotonic_ms, occurred_at,
          payload_json, payload_hash
        ) VALUES (
          @event_id, @session_id, @session_offset, @schema_version, @kind,
          @idempotency_key, @trace_id, @causation_id, @correlation_id, @turn_id,
          @generation_id, @utterance_id, @action_transaction_id, @actor,
          @policy_version, @privacy_class, @monotonic_ms, @occurred_at,
          @payload_json, @payload_hash
        )`,
      );
      const storedEvents: StoredSessionEvent[] = [];
      events.forEach((event, index) => {
        const stored: StoredSessionEvent = {
          ...event,
          sessionOffset: expectedOffset + index + 1,
        };
        validateStoredSessionEvent(stored);
        insertEvent.run(eventToRow(stored));
        storedEvents.push(stored);
      });

      const updatedAt = Math.max(
        session.updatedAt,
        ...storedEvents.map((event) => event.occurredAt),
      );
      const lifecycle = lifecycleAfter(session.lifecycle, storedEvents);
      const endedAt =
        lifecycle === "closed"
          ? storedEvents[storedEvents.length - 1].occurredAt
          : session.endedAt;
      const lastOffset = expectedOffset + storedEvents.length;
      this.db
        .prepare(
          `UPDATE agent_sessions
           SET last_offset = ?, lifecycle = ?, updated_at = ?, ended_at = ?
           WHERE id = ?`,
        )
        .run(lastOffset, lifecycle, updatedAt, endedAt, sessionId);

      const insertEffect = this.db.prepare(
        `INSERT INTO effect_journal (
          effect_id, session_id, turn_id, generation_id, kind, state,
          input_hash, deadline_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'requested', ?, ?, ?)`,
      );
      const storedEffects = effects.map((effect) => {
        insertEffect.run(
          effect.effectId,
          sessionId,
          effect.turnId ?? null,
          effect.generationId ?? null,
          effect.kind,
          effect.inputHash,
          effect.deadlineAt,
          updatedAt,
        );
        return this.requireEffect(effect.effectId);
      });

      return {
        events: storedEvents,
        effects: storedEffects,
        deduplicated: false,
        lastOffset,
      };
    });
    return transaction();
  }

  async *read(
    sessionId: string,
    afterOffset = 0,
    limit = 1_000,
  ): AsyncIterable<StoredSessionEvent> {
    assertIdentifier(sessionId, "session id");
    assertNonNegativeInteger(afterOffset, "afterOffset");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new Error("Invalid V3 event read limit");
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM session_events
         WHERE session_id = ? AND session_offset > ?
         ORDER BY session_offset ASC
         LIMIT ?`,
      )
      .all(sessionId, afterOffset, limit) as EventRow[];
    for (const row of rows) yield eventFromRow(row);
  }

  async readByCausation(
    sessionId: string,
    causationId: string,
  ): Promise<StoredSessionEvent[]> {
    assertIdentifier(sessionId, "session id");
    assertIdentifier(causationId, "causation id");
    const rows = this.db
      .prepare(
        `SELECT * FROM session_events
         WHERE session_id = ? AND causation_id = ?
         ORDER BY session_offset ASC`,
      )
      .all(sessionId, causationId) as EventRow[];
    return rows.map(eventFromRow);
  }

  async saveSnapshot(snapshot: SessionSnapshot): Promise<void> {
    assertIdentifier(snapshot.sessionId, "session id");
    assertIdentifier(snapshot.projectorVersion, "projector version");
    assertNonNegativeInteger(snapshot.throughOffset, "throughOffset");
    assertEpoch(snapshot.createdAt, "createdAt");
    const session = this.requireSession(snapshot.sessionId);
    if (snapshot.throughOffset > session.lastOffset) {
      throw new Error("V3 snapshot exceeds canonical event offset");
    }
    const stateJson = canonicalSessionJson(snapshot.state);
    const stateHash = hashText(stateJson);
    if (snapshot.stateHash !== stateHash) {
      throw new Error("V3 snapshot state hash mismatch");
    }
    this.db
      .prepare(
        `INSERT INTO session_snapshots (
          session_id, through_offset, projector_version, state_json,
          state_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, through_offset, projector_version)
        DO UPDATE SET
          state_json = excluded.state_json,
          state_hash = excluded.state_hash,
          created_at = excluded.created_at`,
      )
      .run(
        snapshot.sessionId,
        snapshot.throughOffset,
        snapshot.projectorVersion,
        stateJson,
        stateHash,
        snapshot.createdAt,
      );
  }

  async loadLatestSnapshot(
    sessionId: string,
    projectorVersion: string,
  ): Promise<SessionSnapshot | null> {
    assertIdentifier(sessionId, "session id");
    assertIdentifier(projectorVersion, "projector version");
    const row = this.db
      .prepare(
        `SELECT session_id, through_offset, projector_version, state_json,
                state_hash, created_at
         FROM session_snapshots
         WHERE session_id = ? AND projector_version = ?
         ORDER BY through_offset DESC
         LIMIT 1`,
      )
      .get(sessionId, projectorVersion) as
      | {
          session_id: string;
          through_offset: number;
          projector_version: string;
          state_json: string;
          state_hash: string;
          created_at: number;
        }
      | undefined;
    if (!row) return null;
    if (hashText(row.state_json) !== row.state_hash) {
      this.reportSnapshotIssue(sessionId, row.through_offset);
      return null;
    }
    try {
      return {
        sessionId: row.session_id,
        throughOffset: row.through_offset,
        projectorVersion: row.projector_version,
        state: JSON.parse(row.state_json) as unknown,
        stateHash: row.state_hash,
        createdAt: row.created_at,
      };
    } catch {
      this.reportSnapshotIssue(sessionId, row.through_offset);
      return null;
    }
  }

  async listRecoverableSessions(): Promise<StoredSession[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_sessions
         WHERE lifecycle IN ('open', 'closing', 'recovering', 'faulted')
         ORDER BY updated_at ASC, id ASC`,
      )
      .all() as SessionRow[];
    return rows.map(sessionFromRow);
  }

  async upgradeProjectorVersion(
    sessionId: string,
    expectedVersion: string,
    nextVersion: string,
    updatedAt: number,
  ): Promise<StoredSession> {
    assertIdentifier(sessionId, "session id");
    assertIdentifier(expectedVersion, "expected projector version");
    assertIdentifier(nextVersion, "next projector version");
    assertEpoch(updatedAt, "updatedAt");
    const current = this.requireSession(sessionId);
    if (current.projectorVersion === nextVersion) return current;
    if (current.projectorVersion !== expectedVersion) {
      throw new Error(
        "V3 session projector version changed during recovery",
      );
    }
    const effectiveTime = Math.max(updatedAt, current.updatedAt);
    const updated = this.db
      .prepare(
        `UPDATE agent_sessions
         SET projector_version = ?, updated_at = ?
         WHERE id = ? AND projector_version = ?`,
      )
      .run(
        nextVersion,
        effectiveTime,
        sessionId,
        expectedVersion,
      );
    if (updated.changes !== 1) {
      throw new Error(
        "V3 session projector upgrade lost its compare-and-set",
      );
    }
    return this.requireSession(sessionId);
  }

  async listNonterminalEffects(sessionId: string): Promise<StoredEffect[]> {
    assertIdentifier(sessionId, "session id");
    const rows = this.db
      .prepare(
        `SELECT * FROM effect_journal
         WHERE session_id = ?
           AND state IN ('requested', 'running', 'cancel_requested')
         ORDER BY updated_at ASC, effect_id ASC`,
      )
      .all(sessionId) as EffectRow[];
    return rows.map(effectFromRow);
  }

  async markEffectStarted(
    effectId: string,
    startedAt: number,
  ): Promise<StoredEffect> {
    assertEpoch(startedAt, "startedAt");
    return this.transitionEffect(
      effectId,
      ["requested"],
      "running",
      startedAt,
      "started_at",
    );
  }

  async requestEffectCancellation(
    effectId: string,
    requestedAt: number,
  ): Promise<StoredEffect> {
    assertEpoch(requestedAt, "requestedAt");
    const current = this.requireEffect(effectId);
    if (current.state === "cancel_requested") return current;
    return this.transitionEffect(
      effectId,
      ["requested", "running"],
      "cancel_requested",
      requestedAt,
      "cancel_requested_at",
    );
  }

  async finishEffect(input: FinishEffectInput): Promise<StoredEffect> {
    assertIdentifier(input.effectId, "effect id");
    assertEpoch(input.finishedAt, "finishedAt");
    assertIdentifier(input.outcomeCategory, "outcome category");
    assertOptionalIdentifier(input.resultRef, "result ref");
    if (
      input.state !== "succeeded" &&
      input.state !== "failed" &&
      input.state !== "canceled" &&
      input.state !== "unknown"
    ) {
      throw new Error("Invalid terminal V3 effect state");
    }
    const current = this.requireEffect(input.effectId);
    if (current.state === input.state) {
      if (
        current.outcomeCategory === input.outcomeCategory &&
        current.resultRef === (input.resultRef ?? null)
      ) {
        return current;
      }
      throw new IdempotencyConflictError(input.effectId);
    }
    if (
      current.state !== "requested" &&
      current.state !== "running" &&
      current.state !== "cancel_requested"
    ) {
      throw new EffectTransitionError(
        input.effectId,
        current.state,
        input.state,
      );
    }
    if (input.finishedAt < current.updatedAt) {
      throw new Error("V3 effect timestamp regressed");
    }
    this.db
      .prepare(
        `UPDATE effect_journal
         SET state = ?, finished_at = ?, outcome_category = ?,
             result_ref = ?, updated_at = ?
         WHERE effect_id = ?`,
      )
      .run(
        input.state,
        input.finishedAt,
        input.outcomeCategory,
        input.resultRef ?? null,
        input.finishedAt,
        input.effectId,
      );
    return this.requireEffect(input.effectId);
  }

  private transitionEffect(
    effectId: string,
    allowedFrom: EffectState[],
    to: EffectState,
    timestamp: number,
    timestampColumn: "started_at" | "cancel_requested_at",
  ): StoredEffect {
    assertIdentifier(effectId, "effect id");
    const current = this.requireEffect(effectId);
    if (!allowedFrom.includes(current.state)) {
      throw new EffectTransitionError(effectId, current.state, to);
    }
    if (timestamp < current.updatedAt) {
      throw new Error("V3 effect timestamp regressed");
    }
    const sql =
      timestampColumn === "started_at"
        ? `UPDATE effect_journal
           SET state = ?, started_at = ?, updated_at = ?
           WHERE effect_id = ?`
        : `UPDATE effect_journal
           SET state = ?, cancel_requested_at = ?, updated_at = ?
           WHERE effect_id = ?`;
    this.db.prepare(sql).run(to, timestamp, timestamp, effectId);
    return this.requireEffect(effectId);
  }

  private selectSession(sessionId: string): StoredSession | null {
    const row = this.db
      .prepare("SELECT * FROM agent_sessions WHERE id = ?")
      .get(sessionId) as SessionRow | undefined;
    return row ? sessionFromRow(row) : null;
  }

  private requireSession(sessionId: string): StoredSession {
    const session = this.selectSession(sessionId);
    if (!session) throw new Error(`Unknown V3 session: ${sessionId}`);
    return session;
  }

  private selectEventByIdempotency(
    sessionId: string,
    idempotencyKey: string,
  ): EventRow | null {
    return (
      (this.db
        .prepare(
          `SELECT * FROM session_events
           WHERE session_id = ? AND idempotency_key = ?`,
        )
        .get(sessionId, idempotencyKey) as EventRow | undefined) ?? null
    );
  }

  private selectEffect(effectId: string): StoredEffect | null {
    const row = this.db
      .prepare("SELECT * FROM effect_journal WHERE effect_id = ?")
      .get(effectId) as EffectRow | undefined;
    return row ? effectFromRow(row) : null;
  }

  private selectLastMonotonicMs(sessionId: string): number {
    const row = this.db
      .prepare(
        `SELECT monotonic_ms AS value
         FROM session_events
         WHERE session_id = ?
         ORDER BY session_offset DESC
         LIMIT 1`,
      )
      .get(sessionId) as { value: number } | undefined;
    return row?.value ?? 0;
  }

  private requireEffect(effectId: string): StoredEffect {
    const effect = this.selectEffect(effectId);
    if (!effect) throw new Error(`Unknown V3 effect: ${effectId}`);
    return effect;
  }

  private reportSnapshotIssue(sessionId: string, throughOffset: number): void {
    this.options.onIntegrityIssue?.({
      kind: "snapshot_hash_mismatch",
      sessionId,
      throughOffset,
    });
  }
}

function eventToRow(event: StoredSessionEvent): Record<string, unknown> {
  return {
    event_id: event.eventId,
    session_id: event.sessionId,
    session_offset: event.sessionOffset,
    schema_version: event.schemaVersion,
    kind: event.kind,
    idempotency_key: event.idempotencyKey,
    trace_id: event.traceId,
    causation_id: event.causationId ?? null,
    correlation_id: event.correlationId ?? null,
    turn_id: event.turnId ?? null,
    generation_id: event.generationId ?? null,
    utterance_id: event.utteranceId ?? null,
    action_transaction_id: event.actionTransactionId ?? null,
    actor: event.actor,
    policy_version: event.policyVersion,
    privacy_class: event.privacyClass,
    monotonic_ms: event.monotonicMs,
    occurred_at: event.occurredAt,
    payload_json: canonicalSessionJson(event.payload),
    payload_hash: event.payloadHash,
  };
}

function eventFromRow(row: EventRow): StoredSessionEvent {
  const event: StoredSessionEvent = {
    schemaVersion: row.schema_version as typeof SESSION_EVENT_SCHEMA_VERSION,
    eventId: row.event_id,
    sessionId: row.session_id,
    sessionOffset: row.session_offset,
    idempotencyKey: row.idempotency_key,
    traceId: row.trace_id,
    policyVersion: row.policy_version,
    monotonicMs: row.monotonic_ms,
    occurredAt: row.occurred_at,
    payloadHash: row.payload_hash,
    kind: row.kind as StoredSessionEvent["kind"],
    actor: row.actor as StoredSessionEvent["actor"],
    privacyClass: row.privacy_class as StoredSessionEvent["privacyClass"],
    payload: JSON.parse(row.payload_json) as Readonly<Record<string, unknown>>,
    ...(row.causation_id ? { causationId: row.causation_id } : {}),
    ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
    ...(row.turn_id ? { turnId: row.turn_id } : {}),
    ...(row.generation_id !== null
      ? { generationId: row.generation_id }
      : {}),
    ...(row.utterance_id ? { utteranceId: row.utterance_id } : {}),
    ...(row.action_transaction_id
      ? { actionTransactionId: row.action_transaction_id }
      : {}),
  };
  validateStoredSessionEvent(event);
  return event;
}

function sessionFromRow(row: SessionRow): StoredSession {
  return {
    id: row.id,
    schemaVersion: row.schema_version,
    lifecycle: row.lifecycle,
    policySnapshotId: row.policy_snapshot_id,
    lastOffset: row.last_offset,
    projectorVersion: row.projector_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
  };
}

function effectFromRow(row: EffectRow): StoredEffect {
  if (!EFFECT_STATE_SET.has(row.state)) {
    throw new Error(`Corrupt V3 effect state: ${row.state}`);
  }
  return {
    effectId: row.effect_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    generationId: row.generation_id,
    kind: row.kind,
    state: row.state,
    inputHash: row.input_hash,
    deadlineAt: row.deadline_at,
    startedAt: row.started_at,
    cancelRequestedAt: row.cancel_requested_at,
    finishedAt: row.finished_at,
    outcomeCategory: row.outcome_category,
    resultRef: row.result_ref,
    updatedAt: row.updated_at,
  };
}

function assertDuplicateEventMatches(
  proposed: NewSessionEvent,
  stored: StoredSessionEvent,
): void {
  if (
    proposed.kind !== stored.kind ||
    proposed.payloadHash !== stored.payloadHash ||
    proposed.policyVersion !== stored.policyVersion ||
    proposed.actor !== stored.actor ||
    proposed.privacyClass !== stored.privacyClass ||
    (proposed.turnId ?? null) !== (stored.turnId ?? null) ||
    (proposed.generationId ?? null) !== (stored.generationId ?? null) ||
    (proposed.utteranceId ?? null) !== (stored.utteranceId ?? null) ||
    (proposed.actionTransactionId ?? null) !==
      (stored.actionTransactionId ?? null)
  ) {
    throw new IdempotencyConflictError(proposed.idempotencyKey);
  }
}

function lifecycleAfter(
  current: string,
  events: StoredSessionEvent[],
): string {
  let lifecycle = current;
  for (const event of events) {
    if (event.kind === "session.opened" || event.kind === "session.recovered") {
      lifecycle = "open";
    } else if (event.kind === "session.close_requested") {
      lifecycle = "closing";
    } else if (event.kind === "session.closed") {
      lifecycle = "closed";
    } else if (event.kind === "session.faulted") {
      lifecycle = "faulted";
    }
  }
  return lifecycle;
}

function validateEffectIntent(effect: NewEffectIntent): void {
  assertIdentifier(effect.effectId, "effect id");
  assertIdentifier(effect.kind, "effect kind");
  assertOptionalIdentifier(effect.turnId, "turn id");
  if (effect.generationId !== undefined) {
    assertNonNegativeInteger(effect.generationId, "generation id");
  }
  if (!/^[a-f0-9]{64}$/.test(effect.inputHash)) {
    throw new Error("Invalid V3 effect input hash");
  }
  assertEpoch(effect.deadlineAt, "effect deadline");
}

function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashSessionSnapshotState(state: unknown): string {
  return hashText(canonicalSessionJson(state));
}

function assertIdentifier(
  value: unknown,
  field: string,
): asserts value is string {
  if (typeof value !== "string" || !SAFE_ID.test(value)) {
    throw new Error(`Invalid V3 ${field}`);
  }
}

function assertOptionalIdentifier(value: unknown, field: string): void {
  if (value !== undefined) assertIdentifier(value, field);
}

function assertNonNegativeInteger(value: unknown, field: string): void {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`Invalid V3 ${field}`);
  }
}

function assertEpoch(value: unknown, field: string): void {
  assertNonNegativeInteger(value, field);
}
