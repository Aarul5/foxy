import { createHash } from "crypto";
import type { VoiceJsonSchema } from "./types";

const BLOCKED_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_JSON_BYTES = 32 * 1024;
const MAX_DEPTH = 8;

export class VoiceToolSchemaError extends Error {
  readonly code = "VOICE_TOOL_SCHEMA_INVALID";

  constructor(readonly path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "VoiceToolSchemaError";
  }
}

export function normalizeVoiceToolArguments(
  value: unknown,
  schema: VoiceJsonSchema,
): Record<string, unknown> {
  const normalized = normalizeValue(value, schema, "$", 0);
  if (!isRecord(normalized))
    throw new VoiceToolSchemaError("$", "tool arguments must be an object");
  const encoded = stableJson(normalized);
  if (Buffer.byteLength(encoded, "utf8") > MAX_JSON_BYTES)
    throw new VoiceToolSchemaError("$", "tool arguments exceed 32 KiB");
  return normalized;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashVoiceInvocation(
  toolName: string,
  toolVersion: string,
  arguments_: Record<string, unknown>,
  preview: string,
): string {
  return createHash("sha256")
    .update(`${toolName}@${toolVersion}\0${stableJson(arguments_)}\0${preview}`)
    .digest("hex");
}

export function sanitizeVoicePreview(value: string, maxLength = 240): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\[(?:confirm|tool|tone)[^\]]*\]/gi, "(untrusted tag removed)")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function normalizeValue(
  value: unknown,
  schema: VoiceJsonSchema,
  path: string,
  depth: number,
): unknown {
  if (depth > MAX_DEPTH)
    throw new VoiceToolSchemaError(path, `maximum depth ${MAX_DEPTH} exceeded`);
  if (schema.enum && !schema.enum.some((item) => stableJson(item) === stableJson(value)))
    throw new VoiceToolSchemaError(path, "value is not in the allowed enum");

  switch (schema.type) {
    case "object": {
      if (!isRecord(value)) throw new VoiceToolSchemaError(path, "expected object");
      const keys = Object.keys(value);
      if (keys.length > (schema.maxProperties ?? 64))
        throw new VoiceToolSchemaError(path, "too many properties");
      for (const key of keys) {
        if (BLOCKED_KEYS.has(key))
          throw new VoiceToolSchemaError(`${path}.${key}`, "unsafe property name");
      }
      for (const required of schema.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(value, required))
          throw new VoiceToolSchemaError(`${path}.${required}`, "required property missing");
      }
      const output: Record<string, unknown> = Object.create(null);
      for (const key of keys.sort()) {
        const childSchema = schema.properties?.[key];
        if (!childSchema) {
          if (schema.additionalProperties === false)
            throw new VoiceToolSchemaError(`${path}.${key}`, "unknown property");
          output[key] = normalizeUnspecified(
            value[key],
            typeof schema.additionalProperties === "object"
              ? schema.additionalProperties
              : undefined,
            `${path}.${key}`,
            depth + 1,
          );
        } else {
          output[key] = normalizeValue(value[key], childSchema, `${path}.${key}`, depth + 1);
        }
      }
      return output;
    }
    case "array": {
      if (!Array.isArray(value)) throw new VoiceToolSchemaError(path, "expected array");
      if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? 128))
        throw new VoiceToolSchemaError(path, "array length is outside limits");
      return value.map((item, index) =>
        normalizeValue(item, schema.items ?? {}, `${path}[${index}]`, depth + 1),
      );
    }
    case "string":
      if (typeof value !== "string") throw new VoiceToolSchemaError(path, "expected string");
      if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? 8_192))
        throw new VoiceToolSchemaError(path, "string length is outside limits");
      return value;
    case "number":
    case "integer":
      if (typeof value !== "number" || !Number.isFinite(value))
        throw new VoiceToolSchemaError(path, "expected finite number");
      if (schema.type === "integer" && !Number.isInteger(value))
        throw new VoiceToolSchemaError(path, "expected integer");
      if (value < (schema.minimum ?? -Number.MAX_VALUE) || value > (schema.maximum ?? Number.MAX_VALUE))
        throw new VoiceToolSchemaError(path, "number is outside limits");
      return value;
    case "boolean":
      if (typeof value !== "boolean") throw new VoiceToolSchemaError(path, "expected boolean");
      return value;
    case "null":
      if (value !== null) throw new VoiceToolSchemaError(path, "expected null");
      return null;
    default:
      return normalizeUnspecified(value, undefined, path, depth);
  }
}

function normalizeUnspecified(
  value: unknown,
  schema: VoiceJsonSchema | undefined,
  path: string,
  depth: number,
): unknown {
  if (schema) return normalizeValue(value, schema, path, depth);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (value.length > 128) throw new VoiceToolSchemaError(path, "array too large");
    return value.map((item, index) =>
      normalizeUnspecified(item, undefined, `${path}[${index}]`, depth + 1),
    );
  }
  if (isRecord(value)) return normalizeValue(value, { type: "object" }, path, depth);
  throw new VoiceToolSchemaError(path, "unsupported JSON value");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
