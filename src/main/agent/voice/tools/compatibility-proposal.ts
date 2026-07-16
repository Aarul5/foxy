import { sanitizeVoicePreview } from "./schema";
import type { StructuredVoiceToolProposal } from "./types";

export type ParsedCompatibilityProposal =
  | { structured: true; proposal: StructuredVoiceToolProposal }
  | { structured: false; preview: string };

/**
 * `[CONFIRM]` is presentation compatibility only. Authority exists only when
 * its body is a strict structured proposal accepted by the application router.
 */
export function parseCompatibilityProposal(
  raw: string,
): ParsedCompatibilityProposal {
  const body = raw.trim();
  if (Buffer.byteLength(body, "utf8") > 32 * 1024)
    throw new Error("Voice tool proposal is too large");
  if (!body.startsWith("{")) {
    return {
      structured: false,
      preview: sanitizeVoicePreview(body || "Should I go ahead?"),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("Voice tool proposal JSON is invalid");
  }
  if (!isRecord(parsed)) throw new Error("Voice tool proposal must be an object");
  const keys = Object.keys(parsed).sort();
  if (keys.some((key) => !["arguments", "tool", "version"].includes(key)))
    throw new Error("Voice tool proposal contains untrusted authority fields");
  if (typeof parsed.tool !== "string" || !isRecord(parsed.arguments))
    throw new Error("Voice tool proposal is missing tool or arguments");
  if (parsed.version !== undefined && typeof parsed.version !== "string")
    throw new Error("Voice tool proposal version is invalid");
  return {
    structured: true,
    proposal: {
      tool: parsed.tool,
      version: parsed.version,
      arguments: parsed.arguments,
    },
  };
}

export function buildAuthorizedExecutionPrompt(
  toolName: string,
  toolVersion: string,
  arguments_: Record<string, unknown>,
): string {
  return (
    "Execute the one application-authorized connector call now. " +
    `Call exactly ${toolName} version ${toolVersion} with exactly these JSON arguments: ` +
    `${JSON.stringify(arguments_)}. Do not call any other tool and do not change any value. ` +
    "Then report the trusted result in one short sentence."
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
