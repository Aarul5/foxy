import { HookEvent, HookEventType, CliProvider } from "../../shared/types";

// ─── Event Name Mapping Tables ───────────────────────────────────

/** Copilot sends camelCase event names — map to Notchy's PascalCase HookEventType */
const COPILOT_EVENT_MAP: Record<string, HookEventType> = {
  sessionStart: HookEventType.SessionStart,
  sessionEnd: HookEventType.SessionEnd,
  userPromptSubmitted: HookEventType.UserPromptSubmit,
  preToolUse: HookEventType.PreToolUse,
  postToolUse: HookEventType.PostToolUse,
  errorOccurred: HookEventType.Notification,
};

/** Codex uses identical PascalCase names — pass through */
const CODEX_EVENT_MAP: Record<string, HookEventType> = {
  SessionStart: HookEventType.SessionStart,
  PreToolUse: HookEventType.PreToolUse,
  PostToolUse: HookEventType.PostToolUse,
  UserPromptSubmit: HookEventType.UserPromptSubmit,
  Stop: HookEventType.Stop,
};

/** Gemini uses Before/After naming convention */
const GEMINI_EVENT_MAP: Record<string, HookEventType> = {
  SessionStart: HookEventType.SessionStart,
  SessionEnd: HookEventType.SessionEnd,
  BeforeModel: HookEventType.UserPromptSubmit,
  AfterModel: HookEventType.AssistantResponse,
  BeforeTool: HookEventType.PreToolUse,
  AfterTool: HookEventType.PostToolUse,
  PreCompress: HookEventType.PreCompact,
  Notification: HookEventType.Notification,
  BeforeAgent: HookEventType.SubagentStart,
  AfterAgent: HookEventType.SubagentStop,
};

/** Provider-specific event maps indexed by CliProvider */
const EVENT_MAPS: Partial<Record<CliProvider, Record<string, HookEventType>>> =
  {
    [CliProvider.Copilot]: COPILOT_EVENT_MAP,
    [CliProvider.Codex]: CODEX_EVENT_MAP,
    [CliProvider.Gemini]: GEMINI_EVENT_MAP,
    // Claude Code uses native PascalCase — no mapping needed
  };

// ─── Copilot Field Remapping ─────────────────────────────────────

/** Copilot sends camelCase fields — remap to Notchy's snake_case */
const COPILOT_FIELD_MAP: Record<string, string> = {
  toolName: "tool_name",
  toolArgs: "tool_input",
  sessionId: "session_id",
  toolUseId: "tool_use_id",
  toolResponse: "tool_response",
};

/**
 * Normalize a raw hook event JSON from any CLI provider into Notchy's
 * internal HookEvent format.
 *
 * - Maps provider-specific event names to HookEventType
 * - Remaps camelCase fields (Copilot) to snake_case
 * - Ensures cli_provider and hook_event_name are always present
 */
export function normalizeHookEvent(raw: Record<string, any>): HookEvent {
  const provider: CliProvider =
    raw.cli_provider ?? CliProvider.ClaudeCode;

  // Determine the raw event name from the payload
  const rawEventName: string =
    raw.hook_event_name ?? raw.event ?? raw.eventName ?? "";

  // Map the event name using the provider's mapping table
  let normalizedEventName: string = rawEventName;
  const eventMap = EVENT_MAPS[provider];
  if (eventMap && rawEventName in eventMap) {
    normalizedEventName = eventMap[rawEventName];
  }

  // Start with a copy of the raw payload
  const normalized: Record<string, any> = { ...raw };

  // Remap Copilot camelCase fields to snake_case
  if (provider === CliProvider.Copilot) {
    for (const [camelKey, snakeKey] of Object.entries(COPILOT_FIELD_MAP)) {
      if (camelKey in normalized && !(snakeKey in normalized)) {
        normalized[snakeKey] = normalized[camelKey];
        delete normalized[camelKey];
      }
    }
  }

  // Ensure required fields are always present
  normalized.hook_event_name = normalizedEventName;
  normalized.cli_provider = provider;
  normalized.session_id = normalized.session_id ?? "";
  normalized.timestamp = normalized.timestamp ?? Date.now();

  return normalized as HookEvent;
}
