import { randomUUID } from "crypto";

export const VOICE_EVENT_SCHEMA_VERSION = 1 as const;

export type VoiceEventProducer =
  | "renderer"
  | "orchestrator"
  | "stt"
  | "llm"
  | "tool"
  | "tts"
  | "speaker";

export type VoiceEventPrivacy = "metadata" | "content" | "sensitive";

export type VoiceEventKind =
  | "audio.device_changed"
  | "audio.frame_available"
  | "audio.clipped"
  | "audio.capture_failed"
  | "vad.speech_started"
  | "vad.speech_probability"
  | "vad.endpoint_candidate"
  | "vad.speech_ended"
  | "aec.mode_changed"
  | "aec.echo_leak"
  | "transcript.partial"
  | "transcript.stable"
  | "transcript.final"
  | "transcript.failed"
  | "turn.started"
  | "turn.interrupt_requested"
  | "turn.cancelled"
  | "turn.completed"
  | "voice.state_changed"
  | "voice.state_violation"
  | "model.started"
  | "response.delta"
  | "response.completed"
  | "model.usage"
  | "model.failed"
  | "tool.proposed"
  | "tool.permission_required"
  | "tool.authorized"
  | "tool.started"
  | "tool.progress"
  | "tool.completed"
  | "tool.failed"
  | "speech.segment_planned"
  | "tts.frame"
  | "tts.completed"
  | "playback.started"
  | "playback.underrun"
  | "playback.flushed"
  | "playback.completed";

export type VoiceEventPayload = Readonly<Record<string, unknown>>;

export interface VoiceEvent<
  TKind extends VoiceEventKind = VoiceEventKind,
  TPayload extends VoiceEventPayload = VoiceEventPayload,
> {
  schemaVersion: typeof VOICE_EVENT_SCHEMA_VERSION;
  eventId: string;
  traceId: string;
  sessionId: string;
  turnId: number;
  generation: number;
  seq: number;
  monotonicMs: number;
  wallTime: string;
  producer: VoiceEventProducer;
  kind: TKind;
  privacy: VoiceEventPrivacy;
  payload: TPayload;
}

export interface VoiceEventFactoryOptions {
  sessionId: string;
  traceId: string;
  turnId?: number;
  generation?: number;
  monotonicNow?: () => number;
  wallNow?: () => Date;
  idFactory?: () => string;
}

export interface CreateVoiceEventInput<
  TKind extends VoiceEventKind,
  TPayload extends VoiceEventPayload,
> {
  kind: TKind;
  producer: VoiceEventProducer;
  privacy: VoiceEventPrivacy;
  payload: TPayload;
  turnId?: number;
  generation?: number;
}

/** Assigns the single ingress sequence used by one session actor. */
export class VoiceEventFactory {
  private seq = 0;
  private turnId: number;
  private generation: number;
  private readonly monotonicNow: () => number;
  private readonly wallNow: () => Date;
  private readonly idFactory: () => string;
  private traceId: string;

  constructor(private readonly options: VoiceEventFactoryOptions) {
    this.turnId = options.turnId ?? 0;
    this.generation = options.generation ?? 0;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.wallNow = options.wallNow ?? (() => new Date());
    this.idFactory = options.idFactory ?? randomUUID;
    this.traceId = options.traceId;
  }

  setContext(turnId: number, generation: number): void {
    if (!Number.isSafeInteger(turnId) || turnId < 0) throw new Error("Invalid voice turn id");
    if (!Number.isSafeInteger(generation) || generation < 0) {
      throw new Error("Invalid voice generation");
    }
    this.turnId = turnId;
    this.generation = generation;
  }

  setTraceId(traceId: string): void {
    if (!traceId || traceId.length > 128) throw new Error("Invalid voice trace id");
    this.traceId = traceId;
  }

  create<TKind extends VoiceEventKind, TPayload extends VoiceEventPayload>(
    input: CreateVoiceEventInput<TKind, TPayload>,
  ): VoiceEvent<TKind, TPayload> {
    return {
      schemaVersion: VOICE_EVENT_SCHEMA_VERSION,
      eventId: this.idFactory(),
      traceId: this.traceId,
      sessionId: this.options.sessionId,
      turnId: input.turnId ?? this.turnId,
      generation: input.generation ?? this.generation,
      seq: this.seq++,
      monotonicMs: this.monotonicNow(),
      wallTime: this.wallNow().toISOString(),
      producer: input.producer,
      kind: input.kind,
      privacy: input.privacy,
      payload: input.payload,
    };
  }
}

const LOSSY_EVENT_KINDS = new Set<VoiceEventKind>([
  "audio.frame_available",
  "vad.speech_probability",
  "transcript.partial",
  "response.delta",
  "tool.progress",
  "tts.frame",
  "playback.underrun",
]);

export function isLossyVoiceEvent(event: Pick<VoiceEvent, "kind">): boolean {
  return LOSSY_EVENT_KINDS.has(event.kind);
}

export function validateVoiceEvent(event: VoiceEvent): void {
  if (event.schemaVersion !== VOICE_EVENT_SCHEMA_VERSION) {
    throw new Error("Unsupported voice event schema version");
  }
  for (const [field, value] of [
    ["eventId", event.eventId],
    ["traceId", event.traceId],
    ["sessionId", event.sessionId],
  ] as const) {
    if (typeof value !== "string" || value.length < 1 || value.length > 128) {
      throw new Error(`Invalid voice event ${field}`);
    }
  }
  for (const [field, value] of [
    ["turnId", event.turnId],
    ["generation", event.generation],
    ["seq", event.seq],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid voice event ${field}`);
    }
  }
  if (!Number.isFinite(event.monotonicMs) || event.monotonicMs < 0) {
    throw new Error("Invalid voice event monotonic time");
  }
  if (!Number.isFinite(Date.parse(event.wallTime))) {
    throw new Error("Invalid voice event wall time");
  }
  if (!VOICE_EVENT_PRODUCERS.has(event.producer)) {
    throw new Error("Invalid voice event producer");
  }
  if (!VOICE_EVENT_PRIVACY.has(event.privacy)) {
    throw new Error("Invalid voice event privacy class");
  }
  if (!VOICE_EVENT_KINDS.has(event.kind)) {
    throw new Error("Invalid voice event kind");
  }
  if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) {
    throw new Error("Voice event payload must be an object");
  }
  assertNoBulkAudio(event.payload);
}

function assertNoBulkAudio(value: unknown, depth = 0): void {
  if (depth > 12) throw new Error("Voice event payload nesting exceeds limit");
  if (typeof value === "string" && value.length > 65_536) {
    throw new Error("Voice event string exceeds limit");
  }
  if (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof Buffer !== "undefined" && Buffer.isBuffer(value))
  ) {
    throw new Error("Bulk PCM/audio bytes are forbidden on VoiceEventBus");
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    if (value.length > 256) throw new Error("Voice event array exceeds limit");
    for (const item of value) assertNoBulkAudio(item, depth + 1);
    return;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 64) throw new Error("Voice event object exceeds field limit");
  for (const [key, child] of entries) {
    if (/^(pcm|audioBytes|rawAudio)$/i.test(key)) {
      throw new Error("Bulk PCM/audio fields are forbidden on VoiceEventBus");
    }
    assertNoBulkAudio(child, depth + 1);
  }
}

const VOICE_EVENT_PRODUCERS = new Set<VoiceEventProducer>([
  "renderer",
  "orchestrator",
  "stt",
  "llm",
  "tool",
  "tts",
  "speaker",
]);
const VOICE_EVENT_PRIVACY = new Set<VoiceEventPrivacy>([
  "metadata",
  "content",
  "sensitive",
]);
const VOICE_EVENT_KINDS = new Set<VoiceEventKind>([
  "audio.device_changed",
  "audio.frame_available",
  "audio.clipped",
  "audio.capture_failed",
  "vad.speech_started",
  "vad.speech_probability",
  "vad.endpoint_candidate",
  "vad.speech_ended",
  "aec.mode_changed",
  "aec.echo_leak",
  "transcript.partial",
  "transcript.stable",
  "transcript.final",
  "transcript.failed",
  "turn.started",
  "turn.interrupt_requested",
  "turn.cancelled",
  "turn.completed",
  "voice.state_changed",
  "voice.state_violation",
  "model.started",
  "response.delta",
  "response.completed",
  "model.usage",
  "model.failed",
  "tool.proposed",
  "tool.permission_required",
  "tool.authorized",
  "tool.started",
  "tool.progress",
  "tool.completed",
  "tool.failed",
  "speech.segment_planned",
  "tts.frame",
  "tts.completed",
  "playback.started",
  "playback.underrun",
  "playback.flushed",
  "playback.completed",
]);
