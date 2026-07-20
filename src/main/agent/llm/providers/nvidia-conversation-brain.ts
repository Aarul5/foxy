import { randomUUID } from "crypto";
import type { LlmProviderSettings, LlmRouteTask } from "../../../../shared/llm-provider-settings";
import type { VoiceReply } from "../../voice/brain";
import { routeNvidiaModel } from "./model-router";
import type { LlmChatMessage, StreamingLlmProvider } from "./types";

export interface NvidiaConversationBrainOptions {
  provider: StreamingLlmProvider;
  getSettings: () => LlmProviderSettings;
  system: string | (() => string);
  maxMessages?: number;
}

/** Stateful voice conversation over a stateless OpenAI-compatible provider. */
export class NvidiaConversationBrain {
  private controller: AbortController | null = null;
  private readonly sessions = new Map<string, LlmChatMessage[]>();

  constructor(private readonly options: NvidiaConversationBrainOptions) {}

  busy(): boolean { return this.controller !== null; }
  abort(): void { this.controller?.abort(); }
  dispose(): void { this.abort(); this.sessions.clear(); }

  async ask(prompt: string, sessionId?: string): Promise<VoiceReply> {
    const { id, messages } = this.turn(prompt, sessionId);
    const controller = this.begin();
    try {
      const model = this.modelFor(prompt);
      const result = await this.options.provider.complete({
        model,
        messages,
        system: this.system(),
        task: classifyTask(prompt),
        maxTokens: 2_048,
        reasoning: classifyTask(prompt) === "reasoning",
      }, controller.signal);
      this.finish(id, messages, result.text);
      return { text: result.text, sessionId: id };
    } catch (error) {
      this.rollback(id, messages);
      throw error;
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }

  async askStream(
    prompt: string,
    sessionId: string | undefined,
    _model: string | undefined,
    _authorization: undefined,
    onDelta: (text: string, msgIndex: number) => void,
  ): Promise<VoiceReply> {
    const { id, messages } = this.turn(prompt, sessionId);
    const controller = this.begin();
    let text = "";
    try {
      const task = classifyTask(prompt);
      const model = this.modelFor(prompt);
      for await (const event of this.options.provider.stream({
        model,
        messages,
        system: this.system(),
        task,
        maxTokens: 2_048,
        reasoning: task === "reasoning",
      }, controller.signal)) {
        if (event.type === "text-delta") {
          text += event.text;
          onDelta(event.text, 0);
        }
        // Reasoning deltas are deliberately not shown or spoken.
      }
      this.finish(id, messages, text);
      return { text, sessionId: id };
    } catch (error) {
      this.rollback(id, messages);
      throw error;
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }

  private begin(): AbortController {
    if (this.controller) throw new Error("NVIDIA voice brain is busy");
    this.controller = new AbortController();
    return this.controller;
  }

  private turn(prompt: string, sessionId?: string): { id: string; messages: LlmChatMessage[] } {
    const id = sessionId?.startsWith("nvidia:") ? sessionId : `nvidia:${randomUUID()}`;
    const messages = this.sessions.get(id) ?? [];
    messages.push({ role: "user", content: prompt });
    this.sessions.set(id, messages);
    return { id, messages };
  }

  private finish(id: string, messages: LlmChatMessage[], text: string): void {
    messages.push({ role: "assistant", content: text });
    const max = this.options.maxMessages ?? 24;
    if (messages.length > max) messages.splice(0, messages.length - max);
    this.sessions.set(id, messages);
    while (this.sessions.size > 8) this.sessions.delete(this.sessions.keys().next().value!);
  }

  private rollback(id: string, messages: LlmChatMessage[]): void {
    if (messages.at(-1)?.role === "user") messages.pop();
    if (!messages.length) this.sessions.delete(id);
  }

  private system(): string {
    const base = typeof this.options.system === "function" ? this.options.system() : this.options.system;
    return `${base} NVIDIA cloud lane policy: No tools or connectors are available on this lane. Never emit [CONFIRM] or claim to read or change external data. If a request needs a tool, say it must be handled by Foxy's tool-enabled lane.`;
  }

  private modelFor(prompt: string): string {
    const task = classifyTask(prompt);
    return routeNvidiaModel(
      { task, preferLowLatency: task === "conversation" },
      this.options.getSettings(),
    ).model.id;
  }
}

export function classifyTask(prompt: string): LlmRouteTask {
  if (/[^\x00-\x7f]/.test(prompt)) return "multilingual";
  if (/\b(reason|analyse|analyze|compare|debug|why|trade-?off|investigate)\b/i.test(prompt))
    return "reasoning";
  return "conversation";
}
