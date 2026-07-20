const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  DEFAULT_LLM_PROVIDER_SETTINGS,
  migrateLlmProviderSettings,
  validateLlmProviderSettings,
} = loadTs("src/shared/llm-provider-settings.ts");

function rejects(fn, message) {
  try { fn(); ok(false, message); } catch { ok(true, message); }
}

eq(DEFAULT_LLM_PROVIDER_SETTINGS.preference, "claude-cli", "Claude remains the safe default");
eq(DEFAULT_LLM_PROVIDER_SETTINGS.allowCloudPromptData, false, "cloud prompt consent defaults off");
eq(DEFAULT_LLM_PROVIDER_SETTINGS.allowNonCommercialModels, false, "evaluation models default off");
const configured = validateLlmProviderSettings({
  ...DEFAULT_LLM_PROVIDER_SETTINGS,
  preference: "nvidia",
  nvidiaProfileId: "profile-1",
  allowCloudPromptData: true,
  modelByTask: { reasoning: "nvidia/nemotron-3-ultra-550b-a55b" },
});
eq(configured.modelByTask.reasoning, "nvidia/nemotron-3-ultra-550b-a55b", "safe model task override validates");
rejects(() => validateLlmProviderSettings({ ...configured, apiKey: "never-store-me" }), "unknown secret fields are rejected");
rejects(() => validateLlmProviderSettings({ ...configured, allowCloudPromptData: "true" }), "string consent is rejected");
rejects(() => validateLlmProviderSettings({ ...configured, defaultNvidiaModel: "../model" }), "path traversal model id is rejected");
const corrupt = migrateLlmProviderSettings({ ...configured, apiKey: "secret" });
eq(corrupt.preference, "claude-cli", "corrupt persisted settings fail closed");
ok(!("apiKey" in corrupt), "migration never carries credential fields");

report("llm-provider-settings");
