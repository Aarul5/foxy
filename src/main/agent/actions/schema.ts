import { createHash } from "crypto";
import type {
  ActionJsonSchema,
  ActionPreview,
} from "./contracts";

const BLOCKED_KEYS = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);
export const MAX_ACTION_JSON_BYTES = 32 * 1024;
const MAX_ACTION_JSON_DEPTH = 8;

export class ActionSchemaError extends Error {
  readonly code = "ACTION_SCHEMA_INVALID";

  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "ActionSchemaError";
  }
}

export function normalizeActionArguments(
  value: unknown,
  schema: ActionJsonSchema,
): Record<string, unknown> {
  assertExactActionSchema(schema, "input");
  const normalized = normalizeValue(value, schema, "$", 0);
  if (!isRecord(normalized)) {
    throw new ActionSchemaError(
      "$",
      "action arguments must be an object",
    );
  }
  assertBoundedActionJson(normalized, "arguments");
  return normalized;
}

export function normalizeActionResult(
  value: unknown,
  schema: ActionJsonSchema,
): unknown {
  const normalized = normalizeValue(value, schema, "$", 0);
  assertBoundedActionJson(normalized, "result");
  return normalized;
}

export function assertExactActionSchema(
  schema: ActionJsonSchema,
  label: string,
): void {
  if (!schema || schema.type !== "object") {
    throw new Error(`${label} schema must be an object`);
  }
  assertExactObjectNodes(schema, `$${label}`, 0);
}

export function validateActionPreview(
  preview: ActionPreview,
): ActionPreview {
  if (
    !preview ||
    typeof preview.title !== "string" ||
    preview.title.trim().length < 1 ||
    preview.title.length > 120 ||
    typeof preview.summary !== "string" ||
    preview.summary.trim().length < 1 ||
    preview.summary.length > 1_000 ||
    !Array.isArray(preview.fields) ||
    preview.fields.length < 1 ||
    preview.fields.length > 32
  ) {
    throw new Error("Invalid action preview");
  }
  const fields = preview.fields.map((field) => {
    if (
      !field ||
      typeof field.label !== "string" ||
      field.label.trim().length < 1 ||
      field.label.length > 80 ||
      typeof field.value !== "string" ||
      field.value.trim().length < 1 ||
      field.value.length > 500 ||
      typeof field.requiredForVoiceApproval !== "boolean"
    ) {
      throw new Error("Invalid action preview field");
    }
    return {
      label: sanitizeActionText(field.label, 80),
      value: sanitizeActionText(field.value, 500),
      requiredForVoiceApproval:
        field.requiredForVoiceApproval,
    };
  });
  const normalized = {
    title: sanitizeActionText(preview.title, 120),
    summary: sanitizeActionText(preview.summary, 1_000),
    fields,
  };
  assertBoundedActionJson(normalized, "preview");
  return normalized;
}

export function canonicalActionJson(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map(canonicalActionJson).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalActionJson(value[key])}`,
      )
      .join(",")}}`;
  }
  if (
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  throw new Error("Action value is not canonical JSON");
}

export function hashActionValue(value: unknown): string {
  return createHash("sha256")
    .update(canonicalActionJson(value))
    .digest("hex");
}

export function assertBoundedActionJson(
  value: unknown,
  label: string,
): string {
  const encoded = canonicalActionJson(value);
  if (
    Buffer.byteLength(encoded, "utf8") >
    MAX_ACTION_JSON_BYTES
  ) {
    throw new Error(
      `Action ${label} exceeds ${MAX_ACTION_JSON_BYTES} bytes`,
    );
  }
  return encoded;
}

export function sanitizeActionText(
  value: string,
  maxLength: number,
): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\[(?:confirm|tool|action|tone)[^\]]*\]/gi, "(tag removed)")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function assertExactObjectNodes(
  schema: ActionJsonSchema,
  path: string,
  depth: number,
): void {
  if (depth > MAX_ACTION_JSON_DEPTH) {
    throw new Error(`${path} schema exceeds maximum depth`);
  }
  if (
    schema.type === "object" &&
    schema.additionalProperties !== false
  ) {
    throw new Error(
      `${path} object schema must set additionalProperties=false`,
    );
  }
  if (schema.type === "object") {
    const properties = schema.properties ?? {};
    const required = new Set(schema.required ?? []);
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        throw new Error(
          `${path}.${key} required field lacks a schema`,
        );
      }
    }
    for (const [key, child] of Object.entries(properties)) {
      if (BLOCKED_KEYS.has(key)) {
        throw new Error(`${path}.${key} is unsafe`);
      }
      assertExactObjectNodes(child, `${path}.${key}`, depth + 1);
    }
  }
  if (schema.type === "array" && schema.items) {
    assertExactObjectNodes(schema.items, `${path}[]`, depth + 1);
  }
}

function normalizeValue(
  value: unknown,
  schema: ActionJsonSchema,
  path: string,
  depth: number,
): unknown {
  if (depth > MAX_ACTION_JSON_DEPTH) {
    throw new ActionSchemaError(
      path,
      `maximum depth ${MAX_ACTION_JSON_DEPTH} exceeded`,
    );
  }
  if (
    schema.enum &&
    !schema.enum.some(
      (item) =>
        canonicalActionJson(item) === canonicalActionJson(value),
    )
  ) {
    throw new ActionSchemaError(
      path,
      "value is not in the allowed enum",
    );
  }
  switch (schema.type) {
    case "object": {
      if (!isRecord(value)) {
        throw new ActionSchemaError(path, "expected object");
      }
      const keys = Object.keys(value);
      if (keys.length > (schema.maxProperties ?? 64)) {
        throw new ActionSchemaError(
          path,
          "too many properties",
        );
      }
      for (const key of keys) {
        if (BLOCKED_KEYS.has(key)) {
          throw new ActionSchemaError(
            `${path}.${key}`,
            "unsafe property name",
          );
        }
      }
      for (const required of schema.required ?? []) {
        if (
          !Object.prototype.hasOwnProperty.call(value, required)
        ) {
          throw new ActionSchemaError(
            `${path}.${required}`,
            "required property missing",
          );
        }
      }
      const output: Record<string, unknown> =
        Object.create(null);
      for (const key of keys.sort()) {
        const childSchema = schema.properties?.[key];
        if (!childSchema) {
          if (schema.additionalProperties === false) {
            throw new ActionSchemaError(
              `${path}.${key}`,
              "unknown property",
            );
          }
          output[key] = normalizeUnspecified(
            value[key],
            typeof schema.additionalProperties === "object"
              ? schema.additionalProperties
              : undefined,
            `${path}.${key}`,
            depth + 1,
          );
        } else {
          output[key] = normalizeValue(
            value[key],
            childSchema,
            `${path}.${key}`,
            depth + 1,
          );
        }
      }
      return output;
    }
    case "array": {
      if (!Array.isArray(value)) {
        throw new ActionSchemaError(path, "expected array");
      }
      if (
        value.length < (schema.minItems ?? 0) ||
        value.length > (schema.maxItems ?? 128)
      ) {
        throw new ActionSchemaError(
          path,
          "array length is outside limits",
        );
      }
      return value.map((item, index) =>
        normalizeValue(
          item,
          schema.items ?? {},
          `${path}[${index}]`,
          depth + 1,
        ),
      );
    }
    case "string":
      if (typeof value !== "string") {
        throw new ActionSchemaError(path, "expected string");
      }
      if (
        value.length < (schema.minLength ?? 0) ||
        value.length > (schema.maxLength ?? 8_192)
      ) {
        throw new ActionSchemaError(
          path,
          "string length is outside limits",
        );
      }
      return value;
    case "number":
    case "integer":
      if (
        typeof value !== "number" ||
        !Number.isFinite(value)
      ) {
        throw new ActionSchemaError(
          path,
          "expected finite number",
        );
      }
      if (schema.type === "integer" && !Number.isInteger(value)) {
        throw new ActionSchemaError(path, "expected integer");
      }
      if (
        value < (schema.minimum ?? -Number.MAX_VALUE) ||
        value > (schema.maximum ?? Number.MAX_VALUE)
      ) {
        throw new ActionSchemaError(
          path,
          "number is outside limits",
        );
      }
      return value;
    case "boolean":
      if (typeof value !== "boolean") {
        throw new ActionSchemaError(path, "expected boolean");
      }
      return value;
    case "null":
      if (value !== null) {
        throw new ActionSchemaError(path, "expected null");
      }
      return null;
    default:
      return normalizeUnspecified(value, undefined, path, depth);
  }
}

function normalizeUnspecified(
  value: unknown,
  schema: ActionJsonSchema | undefined,
  path: string,
  depth: number,
): unknown {
  if (schema) {
    return normalizeValue(value, schema, path, depth);
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 128) {
      throw new ActionSchemaError(path, "array too large");
    }
    return value.map((item, index) =>
      normalizeUnspecified(
        item,
        undefined,
        `${path}[${index}]`,
        depth + 1,
      ),
    );
  }
  if (isRecord(value)) {
    return normalizeValue(
      value,
      {
        type: "object",
        additionalProperties: {},
      },
      path,
      depth,
    );
  }
  throw new ActionSchemaError(
    path,
    "unsupported JSON value",
  );
}

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return (
    prototype === Object.prototype ||
    prototype === null
  );
}
