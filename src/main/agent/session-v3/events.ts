import { createHash } from "crypto";

export const SESSION_EVENT_SCHEMA_VERSION = 3 as const;
export const MAX_SESSION_EVENT_JSON_BYTES = 64 * 1024;

export const SESSION_EVENT_KINDS = [
  "session.opened",
  "session.close_requested",
  "session.closed",
  "session.recovered",
  "session.faulted",
  "policy.snapshotted",
  "privacy.mode_changed",
  "media.capture_started",
  "media.capture_stopped",
  "media.capture_failed",
  "speech.candidate_started",
  "speech.candidate_ended",
  "endpoint.candidate",
  "endpoint.revoked",
  "endpoint.committed",
  "floor.changed",
  "turn.opened",
  "turn.user_committed",
  "intent.adjudicated",
  "provider.route_pinned",
  "provider.effect_requested",
  "provider.output_observed",
  "provider.effect_failed",
  "turn.completed",
  "turn.canceled",
  "generation.started",
  "generation.cancel_requested",
  "generation.canceled",
  "generation.completed",
  "generation.failed",
  "interruption.candidate",
  "interruption.uncertain",
  "interruption.backchannel",
  "interruption.confirmed",
  "interruption.false_positive",
  "utterance.planned",
  "utterance.aligned",
  "audio.chunk_scheduled",
  "playback.started",
  "playback.progress",
  "playback.stopped",
  "assistant_audio.heard_range",
  "conversation.assistant_prefix_committed",
  "conversation.assistant_unheard_recorded",
  "invariant.violated",
] as const;

export type SessionEventKind = (typeof SESSION_EVENT_KINDS)[number];

export const SESSION_EVENT_ACTORS = [
  "renderer",
  "session",
  "vad",
  "turn_detector",
  "asr",
  "model",
  "tts",
  "speaker",
  "action",
  "recovery",
  "system",
] as const;

export type SessionEventActor = (typeof SESSION_EVENT_ACTORS)[number];

export const SESSION_EVENT_PRIVACY_CLASSES = [
  "metadata",
  "content_ref",
  "sensitive_ref",
] as const;

export type SessionEventPrivacyClass =
  (typeof SESSION_EVENT_PRIVACY_CLASSES)[number];

export type SessionEventPayload = Readonly<Record<string, unknown>>;

export interface SessionEventProposal<
  TKind extends SessionEventKind = SessionEventKind,
  TPayload extends SessionEventPayload = SessionEventPayload,
> {
  kind: TKind;
  actor: SessionEventActor;
  privacyClass: SessionEventPrivacyClass;
  payload: TPayload;
  turnId?: string;
  generationId?: number;
  utteranceId?: string;
  actionTransactionId?: string;
  causationId?: string;
  correlationId?: string;
}

export interface NewSessionEvent<
  TKind extends SessionEventKind = SessionEventKind,
  TPayload extends SessionEventPayload = SessionEventPayload,
> extends SessionEventProposal<TKind, TPayload> {
  schemaVersion: typeof SESSION_EVENT_SCHEMA_VERSION;
  eventId: string;
  sessionId: string;
  idempotencyKey: string;
  traceId: string;
  policyVersion: string;
  monotonicMs: number;
  occurredAt: number;
  payloadHash: string;
}

export interface StoredSessionEvent<
  TKind extends SessionEventKind = SessionEventKind,
  TPayload extends SessionEventPayload = SessionEventPayload,
> extends NewSessionEvent<TKind, TPayload> {
  sessionOffset: number;
}

export interface MaterializeSessionEventInput {
  eventId: string;
  sessionId: string;
  idempotencyKey: string;
  traceId: string;
  policyVersion: string;
  monotonicMs: number;
  occurredAt: number;
  proposal: SessionEventProposal;
}

export interface MaterializeStoredSessionEventInput
  extends MaterializeSessionEventInput {
  sessionOffset: number;
}

const EVENT_KIND_SET = new Set<string>(SESSION_EVENT_KINDS);
const EVENT_ACTOR_SET = new Set<string>(SESSION_EVENT_ACTORS);
const EVENT_PRIVACY_SET = new Set<string>(SESSION_EVENT_PRIVACY_CLASSES);
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FORBIDDEN_PAYLOAD_KEYS =
  /^(?:pcm|pcm16|pcm32|audio|audioBytes|rawAudio|rawPcm|recording|waveform)$/i;

export function materializeNewSessionEvent(
  input: MaterializeSessionEventInput,
): NewSessionEvent {
  const event: NewSessionEvent = {
    ...input.proposal,
    schemaVersion: SESSION_EVENT_SCHEMA_VERSION,
    eventId: input.eventId,
    sessionId: input.sessionId,
    idempotencyKey: input.idempotencyKey,
    traceId: input.traceId,
    policyVersion: input.policyVersion,
    monotonicMs: input.monotonicMs,
    occurredAt: input.occurredAt,
    payloadHash: hashSessionEventPayload(input.proposal.payload),
  };
  validateNewSessionEvent(event);
  return event;
}

export function materializeSessionEvent(
  input: MaterializeStoredSessionEventInput,
): StoredSessionEvent {
  const event: StoredSessionEvent = {
    ...materializeNewSessionEvent(input),
    sessionOffset: input.sessionOffset,
  };
  validateStoredSessionEvent(event);
  return event;
}

export function validateSessionEventProposal(
  proposal: SessionEventProposal,
): void {
  if (!EVENT_KIND_SET.has(proposal.kind)) {
    throw new Error("Invalid V3 session event kind");
  }
  if (!EVENT_ACTOR_SET.has(proposal.actor)) {
    throw new Error("Invalid V3 session event actor");
  }
  if (!EVENT_PRIVACY_SET.has(proposal.privacyClass)) {
    throw new Error("Invalid V3 session event privacy class");
  }
  validateOptionalIdentifier("turnId", proposal.turnId);
  validateOptionalIdentifier("utteranceId", proposal.utteranceId);
  validateOptionalIdentifier(
    "actionTransactionId",
    proposal.actionTransactionId,
  );
  validateOptionalIdentifier("causationId", proposal.causationId);
  validateOptionalIdentifier("correlationId", proposal.correlationId);
  if (
    proposal.generationId !== undefined &&
    (!Number.isSafeInteger(proposal.generationId) ||
      proposal.generationId < 0)
  ) {
    throw new Error("Invalid V3 session event generationId");
  }
  if (!isPlainObject(proposal.payload)) {
    throw new Error("V3 session event payload must be a plain object");
  }
  const canonical = canonicalSessionJson(proposal.payload);
  if (Buffer.byteLength(canonical, "utf8") > MAX_SESSION_EVENT_JSON_BYTES) {
    throw new Error("V3 session event payload exceeds byte limit");
  }
}

export function validateNewSessionEvent(event: NewSessionEvent): void {
  if (event.schemaVersion !== SESSION_EVENT_SCHEMA_VERSION) {
    throw new Error("Unsupported V3 session event schema version");
  }
  validateIdentifier("eventId", event.eventId);
  validateIdentifier("sessionId", event.sessionId);
  validateIdentifier("idempotencyKey", event.idempotencyKey);
  validateIdentifier("traceId", event.traceId);
  validateIdentifier("policyVersion", event.policyVersion);
  if (!Number.isFinite(event.monotonicMs) || event.monotonicMs < 0) {
    throw new Error("Invalid V3 session event monotonicMs");
  }
  if (!Number.isSafeInteger(event.occurredAt) || event.occurredAt < 0) {
    throw new Error("Invalid V3 session event occurredAt");
  }
  if (!/^[a-f0-9]{64}$/.test(event.payloadHash)) {
    throw new Error("Invalid V3 session event payloadHash");
  }
  validateSessionEventProposal(event);
  if (hashSessionEventPayload(event.payload) !== event.payloadHash) {
    throw new Error("V3 session event payload hash mismatch");
  }
}

export function validateStoredSessionEvent(event: StoredSessionEvent): void {
  validateNewSessionEvent(event);
  if (!Number.isSafeInteger(event.sessionOffset) || event.sessionOffset < 1) {
    throw new Error("Invalid V3 session event sessionOffset");
  }
}

export function hashSessionEventPayload(payload: SessionEventPayload): string {
  return createHash("sha256")
    .update(canonicalSessionJson(payload), "utf8")
    .digest("hex");
}

export function canonicalSessionJson(value: unknown): string {
  const stack = new Set<object>();
  const normalized = normalizeCanonicalValue(value, 0, stack, "$");
  return JSON.stringify(normalized);
}

function normalizeCanonicalValue(
  value: unknown,
  depth: number,
  stack: Set<object>,
  path: string,
): unknown {
  if (depth > 12) {
    throw new Error("V3 session event payload nesting exceeds limit");
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    if (typeof value === "string" && value.length > 32_768) {
      throw new Error("V3 session event string exceeds limit");
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`V3 session event contains non-finite number at ${path}`);
    }
    return value;
  }
  if (
    typeof value === "undefined" ||
    typeof value === "bigint" ||
    typeof value === "symbol" ||
    typeof value === "function"
  ) {
    throw new Error(`V3 session event contains non-JSON value at ${path}`);
  }
  if (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof Buffer !== "undefined" && Buffer.isBuffer(value))
  ) {
    throw new Error("Raw audio/binary data is forbidden in V3 session events");
  }
  if (Array.isArray(value)) {
    if (value.length > 256) {
      throw new Error("V3 session event array exceeds item limit");
    }
    if (stack.has(value)) {
      throw new Error("V3 session event payload must not contain cycles");
    }
    stack.add(value);
    const normalized = value.map((item, index) =>
      normalizeCanonicalValue(item, depth + 1, stack, `${path}[${index}]`),
    );
    stack.delete(value);
    return normalized;
  }
  if (!isPlainObject(value)) {
    throw new Error(`V3 session event contains non-plain object at ${path}`);
  }
  if (stack.has(value)) {
    throw new Error("V3 session event payload must not contain cycles");
  }
  const entries = Object.entries(value);
  if (entries.length > 64) {
    throw new Error("V3 session event object exceeds field limit");
  }
  stack.add(value);
  const normalized: Record<string, unknown> = {};
  for (const [key, child] of entries.sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    if (!key || key.length > 128) {
      throw new Error("V3 session event payload contains invalid key");
    }
    if (FORBIDDEN_PAYLOAD_KEYS.test(key)) {
      throw new Error(
        `Raw audio field ${key} is forbidden in V3 session events`,
      );
    }
    normalized[key] = normalizeCanonicalValue(
      child,
      depth + 1,
      stack,
      `${path}.${key}`,
    );
  }
  stack.delete(value);
  return normalized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateIdentifier(field: string, value: string): void {
  if (typeof value !== "string" || !IDENTIFIER_PATTERN.test(value)) {
    throw new Error(`Invalid V3 session event ${field}`);
  }
}

function validateOptionalIdentifier(
  field: string,
  value: string | undefined,
): void {
  if (value !== undefined) validateIdentifier(field, value);
}
