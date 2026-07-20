import type { LlmProviderSettings } from "../../../../shared/llm-provider-settings";
import type { VoiceBrain, VoiceReply } from "../../voice/brain";
import type { AuthorizedVoiceToolInvocation } from "../../voice/tools/types";
import { NvidiaConversationBrain } from "./nvidia-conversation-brain";

export interface HybridVoiceBrainOptions {
  claude: VoiceBrain;
  nvidia: NvidiaConversationBrain;
  getSettings: () => LlmProviderSettings;
  nvidiaReady: () => boolean;
  onRoute?: (event: {
    provider: "claude-cli" | "nvidia";
    reason: string;
    outcome?: "selected" | "fallback";
    errorCategory?: string;
  }) => void;
}

/** Provider policy boundary for voice. Existing Claude MCP permissions stay intact. */
export class HybridVoiceBrain {
  private active: VoiceBrain | NvidiaConversationBrain | null = null;
  constructor(private readonly options: HybridVoiceBrainOptions) {}

  busy(): boolean { return this.active?.busy() ?? false; }
  abort(): void { this.active?.abort(); }
  dispose(): void { this.options.claude.dispose(); this.options.nvidia.dispose(); }

  ask(
    prompt: string,
    sessionId?: string,
    model?: string,
    authorization?: AuthorizedVoiceToolInvocation,
  ): Promise<VoiceReply> {
    return this.run(prompt, authorization,
      () => this.options.nvidia.ask(prompt, sessionId),
      () => this.options.claude.ask(prompt, claudeSession(sessionId), model, authorization),
      () => true);
  }

  askStream(
    prompt: string,
    sessionId: string | undefined,
    model: string | undefined,
    authorization: AuthorizedVoiceToolInvocation | undefined,
    onDelta: (text: string, msgIndex: number) => void,
  ): Promise<VoiceReply> {
    let cloudOutputStarted = false;
    return this.run(prompt, authorization,
      () => this.options.nvidia.askStream(prompt, sessionId, undefined, undefined, (text, index) => {
        cloudOutputStarted = true;
        onDelta(text, index);
      }),
      () => this.options.claude.askStream(
        prompt, claudeSession(sessionId), model, authorization, onDelta,
      ),
      () => !cloudOutputStarted);
  }

  private async run(
    prompt: string,
    authorization: AuthorizedVoiceToolInvocation | undefined,
    cloud: () => Promise<VoiceReply>,
    claude: () => Promise<VoiceReply>,
    fallbackAllowed: () => boolean,
  ): Promise<VoiceReply> {
    const settings = this.options.getSettings();
    const reason = claudeRouteReason(prompt, authorization, settings, this.options.nvidiaReady());
    if (reason) {
      this.active = this.options.claude;
      this.options.onRoute?.({ provider: "claude-cli", reason, outcome: "selected" });
      try { return await claude(); }
      finally { this.active = null; }
    }
    this.active = this.options.nvidia;
    this.options.onRoute?.({ provider: "nvidia", reason: "configured cloud conversation provider", outcome: "selected" });
    try {
      return await cloud();
    } catch (error) {
      if (!settings.allowAutomaticClaudeFallback || !fallbackAllowed() || isCancelled(error))
        throw error;
      this.options.onRoute?.({
        provider: "claude-cli",
        reason: "NVIDIA request failed",
        outcome: "fallback",
        errorCategory: error instanceof Error && "category" in error
          ? String((error as Error & { category: unknown }).category)
          : "unknown",
      });
      this.active = this.options.claude;
      return await claude();
    } finally {
      this.active = null;
    }
  }
}

function claudeRouteReason(
  prompt: string,
  authorization: AuthorizedVoiceToolInvocation | undefined,
  settings: LlmProviderSettings,
  ready: boolean,
): string | undefined {
  if (settings.preference !== "nvidia") return "Claude CLI selected";
  if (!settings.allowCloudPromptData) return "cloud prompt consent disabled";
  if (!ready) return "NVIDIA profile unavailable or unvalidated";
  if (authorization) return "authorized tool execution stays on Claude permission lane";
  if (/\b(calendar|meeting|email|outlook|slack|notion|azure devops|ado|create|delete|send|schedule)\b/i.test(prompt))
    return "possible connector or tool request stays on Claude permission lane";
  return undefined;
}

function claudeSession(sessionId?: string): string | undefined {
  return sessionId?.startsWith("nvidia:") ? undefined : sessionId;
}

function isCancelled(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "AbortError" || ("category" in error && (error as any).category === "cancelled"));
}
