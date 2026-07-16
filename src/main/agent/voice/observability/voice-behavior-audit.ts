import type {
  VoiceBehaviorAttribute,
  VoiceBehaviorEventPayload,
} from "../../../../shared/voice-orchestration";

const SAFE_EVENT = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+){0,7}$/;
const SAFE_KEY = /^[a-z][a-zA-Z0-9]{0,39}$/;
const FORBIDDEN_KEY = /(audio|bytes|content|prompt|text|transcript|argument|secret|token|key|url|path)/i;
const SAFE_STATE = new Set([
  "idle",
  "recording",
  "listening",
  "thinking",
  "executing_tool",
  "speaking",
  "interrupted",
]);

/** Validate and redact untrusted renderer behavior metadata before persistence. */
export function sanitizeVoiceBehaviorEvent(
  value: unknown,
): VoiceBehaviorEventPayload | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  if (typeof input.name !== "string" || !SAFE_EVENT.test(input.name)) return null;
  if (
    typeof input.occurredAtMs !== "number" ||
    !Number.isFinite(input.occurredAtMs) ||
    input.occurredAtMs < 0
  ) {
    return null;
  }
  const event: VoiceBehaviorEventPayload = {
    name: input.name,
    occurredAtMs: Math.round(input.occurredAtMs),
  };
  if (typeof input.traceId === "string" && /^[A-Za-z0-9:@._-]{1,180}$/.test(input.traceId))
    event.traceId = input.traceId;
  if (typeof input.state === "string" && SAFE_STATE.has(input.state))
    event.state = input.state as VoiceBehaviorEventPayload["state"];
  if (input.attributes && typeof input.attributes === "object") {
    const attributes: Record<string, VoiceBehaviorAttribute> = {};
    for (const [key, raw] of Object.entries(input.attributes).slice(0, 24)) {
      if (!SAFE_KEY.test(key) || FORBIDDEN_KEY.test(key)) continue;
      if (typeof raw === "boolean") attributes[key] = raw;
      else if (typeof raw === "number" && Number.isFinite(raw))
        attributes[key] = Math.max(-86_400_000, Math.min(86_400_000, raw));
      else if (typeof raw === "string")
        attributes[key] = raw.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 160);
    }
    if (Object.keys(attributes).length) event.attributes = attributes;
  }
  return event;
}
