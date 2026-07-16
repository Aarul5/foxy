import { sanitizeVoicePreview } from "./schema";
import { VoiceToolRegistry } from "./tool-registry";
import type { VoiceToolRegistration } from "./types";
import { PREP_READ_TOOLS } from "../../meeting-prep/grounding";

export const VOICE_WRITE_TOOL_NAMES = [
  "mcp__claude_ai_Slack__slack_send_message",
  "mcp__claude_ai_Slack__slack_send_message_draft",
  "mcp__claude_ai_Slack__slack_schedule_message",
  "mcp__claude_ai_Slack__slack_add_reaction",
  "mcp__claude_ai_Slack__slack_create_canvas",
  "mcp__claude_ai_Slack__slack_update_canvas",
  "mcp__claude_ai_Notion__notion-create-pages",
  "mcp__claude_ai_Notion__notion-update-page",
  "mcp__claude_ai_Notion__notion-create-database",
  "mcp__claude_ai_Notion__notion-update-data-source",
  "mcp__claude_ai_Notion__notion-create-comment",
  "mcp__claude_ai_Notion__notion-duplicate-page",
  "mcp__claude_ai_Notion__notion-move-pages",
  "mcp__claude_ai_Notion__notion-create-view",
  "mcp__claude_ai_Notion__notion-update-view",
  "mcp__ado__wit_create_work_item",
  "mcp__ado__wit_update_work_item",
  "mcp__ado__wit_update_work_items_batch",
  "mcp__ado__wit_add_work_item_comment",
  "mcp__ado__wit_add_child_work_items",
  "mcp__ado__wit_update_work_item_comment",
  "mcp__ado__repo_create_pull_request",
  "mcp__ado__repo_update_pull_request",
  "mcp__ado__repo_create_pull_request_thread",
  "mcp__ado__repo_reply_to_comment",
  "mcp__ado__repo_create_branch",
  "mcp__ado__repo_update_pull_request_reviewers",
  "mcp__ado__repo_vote_pull_request",
  "mcp__ado__pipelines_run_pipeline",
  "mcp__ado__pipelines_create_pipeline",
  "mcp__ado__wiki_create_or_update_page",
  "mcp__ado__testplan_create_test_case",
  "mcp__ado__testplan_create_test_plan",
  "mcp__ado__testplan_create_test_suite",
] as const;

export const VOICE_FOXY_READ_TOOL_NAMES = [
  "mcp__foxy__meetings_today",
  "mcp__foxy__meetings_upcoming",
  "mcp__foxy__meeting_prep_latest",
  "mcp__foxy__pending_items",
] as const;

export const VOICE_EXTERNAL_READ_TOOL_NAMES = [...PREP_READ_TOOLS] as const;

const ACTION_LABELS: Record<string, string> = {
  slack_send_message: "Send the Slack message",
  slack_send_message_draft: "Create the Slack message draft",
  slack_schedule_message: "Schedule the Slack message",
  slack_add_reaction: "Add the Slack reaction",
  "notion-create-pages": "Create the Notion page",
  "notion-update-page": "Update the Notion page",
  wit_create_work_item: "Create the Azure DevOps work item",
  wit_update_work_item: "Update the Azure DevOps work item",
  repo_create_pull_request: "Create the Azure DevOps pull request",
  pipelines_run_pipeline: "Run the Azure DevOps pipeline",
};

export function buildVoiceToolRegistry(): VoiceToolRegistry {
  const registry = new VoiceToolRegistry();
  for (const name of VOICE_FOXY_READ_TOOL_NAMES)
    registry.register(localReadRegistration(name));
  for (const name of VOICE_EXTERNAL_READ_TOOL_NAMES)
    registry.register(externalReadRegistration(name));
  for (const name of VOICE_WRITE_TOOL_NAMES) registry.register(registrationFor(name));
  return registry;
}

function externalReadRegistration(name: string): VoiceToolRegistration {
  const connector = name.includes("Slack")
    ? "slack"
    : name.includes("Notion")
      ? "notion"
      : "azure-devops";
  const shortName = name.split("__").at(-1) ?? name;
  return {
    name,
    version: "1",
    inputSchema: { type: "object", maxProperties: 64, additionalProperties: true },
    outputSchema: { type: "object", maxProperties: 64, additionalProperties: true },
    connector,
    requiredAccount: connector,
    riskClass: "external_read",
    sensitivity: "private",
    semantics: "read",
    idempotency: "supported",
    timeoutMs: 60_000,
    cancellable: true,
    redactionPaths: ["token", "access_token", "authorization", "password", "secret"],
    buildPreview: () => `Read ${humanize(shortName).toLowerCase()} from ${connector}`,
  };
}

function localReadRegistration(name: string): VoiceToolRegistration {
  const shortName = name.split("__").at(-1) ?? name;
  const upcoming = shortName === "meetings_upcoming";
  const label: Record<string, string> = {
    meetings_today: "Read today's local meetings",
    meetings_upcoming: "Read upcoming local meetings",
    meeting_prep_latest: "Read the latest local meeting brief",
    pending_items: "Read local pending-item counts",
  };
  return {
    name,
    version: "1",
    inputSchema: upcoming
      ? {
          type: "object",
          properties: { hours: { type: "number", minimum: 1, maximum: 168 } },
          additionalProperties: false,
        }
      : { type: "object", additionalProperties: false },
    outputSchema: { type: "object", maxProperties: 64, additionalProperties: true },
    connector: "local",
    riskClass: "local_read",
    sensitivity: "private",
    semantics: "read",
    idempotency: "supported",
    timeoutMs: 10_000,
    cancellable: true,
    redactionPaths: [],
    buildPreview: (arguments_) =>
      upcoming && typeof arguments_.hours === "number"
        ? `${label[shortName]} within ${arguments_.hours} hours`
        : label[shortName],
  };
}

function registrationFor(name: string): VoiceToolRegistration {
  const connector = name.includes("Slack")
    ? "slack"
    : name.includes("Notion")
      ? "notion"
      : "azure-devops";
  const shortName = name.split("__").at(-1) ?? name;
  return {
    name,
    version: "1",
    inputSchema: {
      type: "object",
      maxProperties: 64,
      additionalProperties: true,
    },
    outputSchema: { type: "object", maxProperties: 64, additionalProperties: true },
    connector,
    requiredAccount: connector,
    riskClass: "reversible_write",
    sensitivity: "private",
    semantics: "write",
    idempotency: "none",
    timeoutMs: 90_000,
    cancellable: false,
    redactionPaths: ["token", "access_token", "authorization", "password", "secret"],
    buildPreview: (arguments_) => buildPreview(shortName, arguments_),
  };
}

function buildPreview(
  shortName: string,
  arguments_: Record<string, unknown>,
): string {
  const label = ACTION_LABELS[shortName] ?? humanize(shortName);
  const target = firstString(arguments_, [
    "channel_name",
    "channel",
    "page_id",
    "title",
    "project",
    "work_item_id",
    "pull_request_id",
    "pipeline_id",
  ]);
  const content = firstString(arguments_, [
    "message",
    "text",
    "comment",
    "body",
    "description",
    "name",
  ]);
  const details = [target && ` for ${target}`, content && `: ${content}`]
    .filter(Boolean)
    .join("");
  return sanitizeVoicePreview(`${label}${details}?`);
}

function firstString(
  value: Record<string, unknown>,
  keys: string[],
): string | null {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim())
      return sanitizeVoicePreview(candidate.trim(), 100);
    if (typeof candidate === "number") return String(candidate);
  }
  return null;
}

function humanize(value: string): string {
  const words = value.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return words ? `${words[0].toUpperCase()}${words.slice(1)}` : "Run the action";
}
