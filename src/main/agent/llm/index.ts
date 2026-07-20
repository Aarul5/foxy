// Foxy Agent — LLM layer public API.
export {
  LlmService,
  parseJsonLenient,
  BudgetExceededError,
  LlmParseError,
} from "./llm-service";
export type { RunStructuredOptions, StructuredOutput } from "./llm-service";
export { NoopBudget, WindowedTokenBudget } from "./budget";
export { ClaudeCliInvoker } from "./claude-cli-invoker";
export type { ClaudeCliOptions } from "./claude-cli-invoker";
export type {
  LlmInvoker,
  LlmInvokeRequest,
  LlmResult,
  LlmUsage,
  BudgetGuard,
  BudgetDecision,
} from "./types";
export { NvidiaChatAdapter, NvidiaProviderError, buildNvidiaPayload, validateNvidiaCredential } from "./providers/nvidia-chat-adapter";
export { NVIDIA_MODEL_CATALOG, getNvidiaModelProfile } from "./providers/nvidia-model-catalog";
export { routeNvidiaModel } from "./providers/model-router";
export { NvidiaConversationBrain, classifyTask } from "./providers/nvidia-conversation-brain";
export { HybridVoiceBrain } from "./providers/hybrid-voice-brain";
export type { StreamingLlmProvider, LlmChatRequest, LlmChatResult, LlmChatStreamEvent, LlmModelProfile } from "./providers/types";
