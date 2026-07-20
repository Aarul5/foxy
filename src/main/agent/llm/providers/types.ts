import type { LlmRouteTask } from "../../../../shared/llm-provider-settings";
import type { LlmUsage } from "../types";

export type LlmModelCapability =
  | "text"
  | "reasoning"
  | "tool-calling"
  | "vision"
  | "video"
  | "multilingual"
  | "structured-output";

export interface LlmModelProfile {
  id: string;
  label: string;
  providerId: "nvidia";
  capabilities: LlmModelCapability[];
  strengths: LlmRouteTask[];
  contextTokens: number;
  defaultMaxTokens: number;
  latencyClass: "fast" | "balanced" | "deliberate";
  licenseUse: "commercial-ok" | "non-commercial-evaluation";
  defaults: { temperature: number; topP: number; seed?: number };
  extensions?: {
    enableThinking?: boolean;
    reasoningBudget?: number;
  };
}

export type LlmChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "video_url"; video_url: { url: string } };

export interface LlmChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | LlmChatContentPart[];
  tool_call_id?: string;
}

export interface LlmToolDefinition {
  type: "function";
  function: { name: string; description?: string; parameters: object };
}

export interface LlmToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface LlmChatRequest {
  model: string;
  messages: LlmChatMessage[];
  system?: string;
  task?: LlmRouteTask;
  tools?: LlmToolDefinition[];
  responseSchema?: object;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  seed?: number;
  reasoning?: boolean;
}

export interface LlmChatResult {
  text: string;
  reasoning?: string;
  toolCalls: LlmToolCall[];
  usage?: LlmUsage;
  finishReason?: string;
}

export type LlmChatStreamEvent =
  | { type: "text-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "tool-call-delta"; toolCall: Partial<LlmToolCall> }
  | { type: "usage"; usage: LlmUsage }
  | { type: "done"; finishReason?: string };

export interface StreamingLlmProvider {
  readonly id: string;
  complete(request: LlmChatRequest, signal: AbortSignal): Promise<LlmChatResult>;
  stream(request: LlmChatRequest, signal: AbortSignal): AsyncIterable<LlmChatStreamEvent>;
}
