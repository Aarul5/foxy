import type { LlmInvoker, LlmInvokeRequest, LlmResult, LlmUsage } from "../types";
import { NVIDIA_DEFAULT_ENDPOINT } from "../../../../shared/llm-provider-settings";
import { getNvidiaModelProfile } from "./nvidia-model-catalog";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmChatStreamEvent,
  LlmToolCall,
  StreamingLlmProvider,
} from "./types";

export type NvidiaErrorCategory =
  | "authentication"
  | "configuration"
  | "network"
  | "rate-limit"
  | "provider"
  | "protocol"
  | "cancelled";

export class NvidiaProviderError extends Error {
  constructor(
    readonly category: NvidiaErrorCategory,
    message: string,
    readonly retryable = false,
    readonly status?: number,
  ) {
    super(message);
    this.name = "NvidiaProviderError";
  }
}

export interface NvidiaProfile {
  apiKey: string;
  endpoint?: string;
}

export interface NvidiaChatAdapterOptions {
  resolveProfile: () => NvidiaProfile | null;
  defaultModel: () => string;
  fetchImpl?: typeof fetch;
  onTelemetry?: (event: {
    model: string;
    operation: "complete" | "stream";
    outcome: "success" | "error" | "cancelled";
    elapsedMs: number;
    firstOutputMs?: number;
    errorCategory?: NvidiaErrorCategory;
    usage?: LlmUsage;
  }) => void;
}

export class NvidiaChatAdapter implements StreamingLlmProvider, LlmInvoker {
  readonly id = "nvidia";
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: NvidiaChatAdapterOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async invoke(request: LlmInvokeRequest): Promise<LlmResult> {
    const result = await this.complete(
      {
        model: this.options.defaultModel(),
        messages: [{ role: "user", content: request.prompt }],
        system: request.system,
        responseSchema: request.jsonSchema,
        maxTokens: request.maxTokens,
      },
      new AbortController().signal,
    );
    return { text: result.text, usage: result.usage };
  }

  async complete(request: LlmChatRequest, signal: AbortSignal): Promise<LlmChatResult> {
    const startedAt = Date.now();
    try {
      const response = await this.request(request, false, signal);
      const body = await response.json() as any;
      const choice = body?.choices?.[0];
      if (!choice?.message)
        throw new NvidiaProviderError("protocol", "NVIDIA response contained no assistant message");
      const result: LlmChatResult = {
        text: contentText(choice.message.content),
        reasoning: contentText(choice.message.reasoning_content) || undefined,
        toolCalls: normalizeToolCalls(choice.message.tool_calls),
        usage: normalizeUsage(body.usage),
        finishReason: choice.finish_reason,
      };
      this.options.onTelemetry?.({
        model: request.model,
        operation: "complete",
        outcome: "success",
        elapsedMs: Date.now() - startedAt,
        firstOutputMs: Date.now() - startedAt,
        usage: result.usage,
      });
      return result;
    } catch (error) {
      const normalized = normalizeError(error, signal);
      this.options.onTelemetry?.({
        model: request.model,
        operation: "complete",
        outcome: normalized.category === "cancelled" ? "cancelled" : "error",
        elapsedMs: Date.now() - startedAt,
        errorCategory: normalized.category,
      });
      throw normalized;
    }
  }

  async *stream(request: LlmChatRequest, signal: AbortSignal): AsyncIterable<LlmChatStreamEvent> {
    const startedAt = Date.now();
    let firstOutputMs: number | undefined;
    let usage: LlmUsage | undefined;
    try {
      const response = await this.request(request, true, signal);
      if (!response.body)
        throw new NvidiaProviderError("protocol", "NVIDIA streaming response had no body");
      const decoder = new TextDecoder();
      let pending = "";
      let done = false;
      for await (const chunk of response.body as any) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const data = line.startsWith("data:") ? line.slice(5).trim() : "";
          if (!data) continue;
          if (data === "[DONE]") {
            done = true;
            continue;
          }
          let parsed: any;
          try { parsed = JSON.parse(data); }
          catch { throw new NvidiaProviderError("protocol", "NVIDIA returned malformed SSE data"); }
          const choice = parsed?.choices?.[0];
          const delta = choice?.delta ?? {};
          const text = contentText(delta.content);
          if (text) {
            firstOutputMs ??= Date.now() - startedAt;
            yield { type: "text-delta", text };
          }
          const reasoning = contentText(delta.reasoning_content);
          if (reasoning) yield { type: "reasoning-delta", text: reasoning };
          for (const toolCall of normalizeToolCalls(delta.tool_calls))
            yield { type: "tool-call-delta", toolCall };
          usage = normalizeUsage(parsed.usage) ?? usage;
          if (parsed.usage) yield { type: "usage", usage: usage! };
          if (choice?.finish_reason) {
            yield { type: "done", finishReason: choice.finish_reason };
            done = true;
          }
        }
      }
      if (!done) yield { type: "done" };
      this.options.onTelemetry?.({
        model: request.model,
        operation: "stream",
        outcome: "success",
        elapsedMs: Date.now() - startedAt,
        firstOutputMs,
        usage,
      });
    } catch (error) {
      const normalized = normalizeError(error, signal);
      this.options.onTelemetry?.({
        model: request.model,
        operation: "stream",
        outcome: normalized.category === "cancelled" ? "cancelled" : "error",
        elapsedMs: Date.now() - startedAt,
        firstOutputMs,
        errorCategory: normalized.category,
      });
      throw normalized;
    }
  }

  private async request(
    request: LlmChatRequest,
    stream: boolean,
    signal: AbortSignal,
  ): Promise<Response> {
    const profile = this.options.resolveProfile();
    if (!profile?.apiKey)
      throw new NvidiaProviderError("configuration", "NVIDIA API profile is not configured");
    const response = await this.fetchImpl(endpoint(profile.endpoint, "chat/completions"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${profile.apiKey}`,
        Accept: stream ? "text/event-stream" : "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildNvidiaPayload(request, stream)),
      signal,
    });
    if (!response.ok) throw responseError(response.status);
    return response;
  }
}

export function buildNvidiaPayload(request: LlmChatRequest, stream: boolean): object {
  const profile = getNvidiaModelProfile(request.model);
  if (!profile) throw new NvidiaProviderError("configuration", `Unsupported NVIDIA model '${request.model}'`);
  if (request.tools?.length && !profile.capabilities.includes("tool-calling"))
    throw new NvidiaProviderError("configuration", `${profile.label} is not configured for tool calling`);
  if (request.responseSchema && !profile.capabilities.includes("structured-output"))
    throw new NvidiaProviderError("configuration", `${profile.label} is not configured for structured output`);
  const payload: Record<string, unknown> = {
    model: profile.id,
    messages: [
      ...(request.system ? [{ role: "system", content: request.system }] : []),
      ...request.messages,
    ],
    temperature: request.temperature ?? profile.defaults.temperature,
    top_p: request.topP ?? profile.defaults.topP,
    max_tokens: Math.min(request.maxTokens ?? profile.defaultMaxTokens, profile.defaultMaxTokens),
    stream,
  };
  const seed = request.seed ?? profile.defaults.seed;
  if (seed !== undefined) payload.seed = seed;
  if (request.tools?.length) payload.tools = request.tools;
  if (request.responseSchema) {
    payload.response_format = {
      type: "json_schema",
      json_schema: { name: "foxy_response", strict: true, schema: request.responseSchema },
    };
  }
  if (profile.extensions?.enableThinking !== undefined) {
    payload.chat_template_kwargs = {
      enable_thinking: request.reasoning ?? profile.extensions.enableThinking,
    };
  }
  if ((request.reasoning ?? true) && profile.extensions?.reasoningBudget)
    payload.reasoning_budget = profile.extensions.reasoningBudget;
  return payload;
}

export async function validateNvidiaCredential(
  profile: { endpoint?: string },
  credential: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; reason?: "authentication" | "network" | "configuration" | "provider" }> {
  try {
    const response = await fetchImpl(endpoint(profile.endpoint, "models"), {
      method: "GET",
      headers: { Authorization: `Bearer ${credential}` },
      signal,
    });
    if (response.ok) return { ok: true };
    if (response.status === 401 || response.status === 403)
      return { ok: false, reason: "authentication" };
    return { ok: false, reason: "provider" };
  } catch (error) {
    if (error instanceof TypeError && /endpoint/i.test(error.message))
      return { ok: false, reason: "configuration" };
    return { ok: false, reason: signal.aborted ? "provider" : "network" };
  }
}

function endpoint(base: string | undefined, path: string): string {
  const value = (base || NVIDIA_DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const url = new URL(`${value}/${path}`);
  if (url.protocol !== "https:") throw new TypeError("NVIDIA endpoint must use HTTPS");
  if (url.hostname !== "integrate.api.nvidia.com")
    throw new TypeError("NVIDIA Build endpoint host is not allowed");
  return url.toString();
}

function responseError(status: number): NvidiaProviderError {
  if (status === 401 || status === 403)
    return new NvidiaProviderError("authentication", "NVIDIA rejected the API credential", false, status);
  if (status === 429)
    return new NvidiaProviderError("rate-limit", "NVIDIA rate limit reached", true, status);
  if (status >= 500)
    return new NvidiaProviderError("provider", "NVIDIA service is temporarily unavailable", true, status);
  return new NvidiaProviderError("provider", `NVIDIA request failed (${status})`, false, status);
}

function normalizeError(error: unknown, signal: AbortSignal): NvidiaProviderError {
  if (error instanceof NvidiaProviderError) return error;
  if (signal.aborted || (error instanceof Error && error.name === "AbortError"))
    return new NvidiaProviderError("cancelled", "NVIDIA request cancelled");
  return new NvidiaProviderError("network", "NVIDIA request could not be completed", true);
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => typeof part === "string" ? part : part?.text ?? "").join("");
}

function normalizeToolCalls(value: unknown): LlmToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.filter(Boolean).map((item: any) => ({
    id: String(item.id ?? ""),
    type: "function" as const,
    function: {
      name: String(item.function?.name ?? ""),
      arguments: String(item.function?.arguments ?? ""),
    },
  }));
}

function normalizeUsage(value: any): LlmUsage | undefined {
  if (!value || typeof value !== "object") return undefined;
  return {
    inputTokens: Number.isFinite(value.prompt_tokens) ? value.prompt_tokens : undefined,
    outputTokens: Number.isFinite(value.completion_tokens) ? value.completion_tokens : undefined,
  };
}
