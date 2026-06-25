// Foxy Agent — LLM layer types.
//
// The service depends on these interfaces, not a concrete engine — so the
// prompt/parse/validate/budget logic is unit-testable with a mock invoker,
// and the real Claude CLI spawner is swapped in at runtime (same DI pattern as
// createAccessTokenProvider / GraphFetch / Clock).

export interface LlmUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface LlmResult {
  /** The model's text output (expected to contain the JSON for structured calls). */
  text: string;
  usage?: LlmUsage;
}

export interface LlmInvokeRequest {
  prompt: string;
  system?: string;
  /** JSON schema for the desired structured output (best-effort; passed to the engine if it supports it). */
  jsonSchema?: object;
  maxTokens?: number;
}

/** Runs the model. Real impl spawns `claude -p`; tests inject a fake. */
export interface LlmInvoker {
  invoke(req: LlmInvokeRequest): Promise<LlmResult>;
}

export interface BudgetDecision {
  allowed: boolean;
  reason?: string;
}

/** Guards against runaway LLM spend (subscription usage / cost). Injectable. */
export interface BudgetGuard {
  check(): BudgetDecision;
  record(usage: LlmUsage | undefined): void;
}
