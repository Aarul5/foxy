export type LlmProviderPreference = "claude-cli" | "nvidia";
export type LlmRouteTask =
  | "conversation"
  | "text"
  | "reasoning"
  | "tool-calling"
  | "vision"
  | "video"
  | "multilingual"
  | "structured-output";

export const NVIDIA_LLM_PROVIDER_ID = "nvidia";
export const NVIDIA_DEFAULT_ENDPOINT = "https://integrate.api.nvidia.com/v1";
export const DEFAULT_NVIDIA_MODEL = "z-ai/glm-5.2";

export interface LlmProviderSettings {
  preference: LlmProviderPreference;
  nvidiaProfileId?: string;
  allowCloudPromptData: boolean;
  allowAutomaticClaudeFallback: boolean;
  autoModelRouting: boolean;
  allowNonCommercialModels: boolean;
  defaultNvidiaModel: string;
  modelByTask: Partial<Record<LlmRouteTask, string>>;
}

export const DEFAULT_LLM_PROVIDER_SETTINGS: LlmProviderSettings = {
  preference: "claude-cli",
  allowCloudPromptData: false,
  allowAutomaticClaudeFallback: true,
  autoModelRouting: false,
  allowNonCommercialModels: false,
  defaultNvidiaModel: DEFAULT_NVIDIA_MODEL,
  modelByTask: {},
};

const TASKS = new Set<LlmRouteTask>([
  "conversation", "text", "reasoning", "tool-calling", "vision", "video",
  "multilingual", "structured-output",
]);
const PREFERENCES = new Set<LlmProviderPreference>(["claude-cli", "nvidia"]);
const ID_RE = /^[a-z0-9][a-z0-9._:/-]{0,159}$/i;

export class LlmProviderSettingsValidationError extends Error {
  constructor(readonly field: string, message: string) {
    super(`Invalid LLM provider setting '${field}': ${message}`);
    this.name = "LlmProviderSettingsValidationError";
  }
}

export function migrateLlmProviderSettings(value: unknown): LlmProviderSettings {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return cloneLlmProviderSettings(DEFAULT_LLM_PROVIDER_SETTINGS);
  const input = value as Record<string, unknown>;
  try {
    return validateLlmProviderSettings({
      ...DEFAULT_LLM_PROVIDER_SETTINGS,
      ...input,
      modelByTask:
        input.modelByTask && typeof input.modelByTask === "object"
          ? input.modelByTask
          : {},
    });
  } catch {
    return cloneLlmProviderSettings(DEFAULT_LLM_PROVIDER_SETTINGS);
  }
}

export function validateLlmProviderSettings(value: unknown): LlmProviderSettings {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new LlmProviderSettingsValidationError("root", "must be an object");
  const input = value as Record<string, unknown>;
  const allowed = new Set([
    "preference", "nvidiaProfileId", "allowCloudPromptData",
    "allowAutomaticClaudeFallback", "autoModelRouting",
    "allowNonCommercialModels", "defaultNvidiaModel", "modelByTask",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key))
      throw new LlmProviderSettingsValidationError(key, "is not allowed");
  }
  if (typeof input.preference !== "string" || !PREFERENCES.has(input.preference as never))
    throw new LlmProviderSettingsValidationError("preference", "is unsupported");
  const requiredBoolean = (key: string): boolean => {
    if (typeof input[key] !== "boolean")
      throw new LlmProviderSettingsValidationError(key, "must be boolean");
    return input[key] as boolean;
  };
  const identifier = (key: string, optional = false): string | undefined => {
    const candidate = input[key];
    if (candidate === undefined && optional) return undefined;
    if (typeof candidate !== "string" || !ID_RE.test(candidate))
      throw new LlmProviderSettingsValidationError(key, "must be a safe identifier");
    return candidate;
  };
  const rawRoutes = input.modelByTask;
  if (!rawRoutes || typeof rawRoutes !== "object" || Array.isArray(rawRoutes))
    throw new LlmProviderSettingsValidationError("modelByTask", "must be an object");
  const modelByTask: Partial<Record<LlmRouteTask, string>> = {};
  for (const [task, model] of Object.entries(rawRoutes)) {
    if (!TASKS.has(task as LlmRouteTask))
      throw new LlmProviderSettingsValidationError(`modelByTask.${task}`, "task is unsupported");
    if (typeof model !== "string" || !ID_RE.test(model))
      throw new LlmProviderSettingsValidationError(`modelByTask.${task}`, "model is invalid");
    modelByTask[task as LlmRouteTask] = model;
  }
  return {
    preference: input.preference as LlmProviderPreference,
    nvidiaProfileId: identifier("nvidiaProfileId", true),
    allowCloudPromptData: requiredBoolean("allowCloudPromptData"),
    allowAutomaticClaudeFallback: requiredBoolean("allowAutomaticClaudeFallback"),
    autoModelRouting: requiredBoolean("autoModelRouting"),
    allowNonCommercialModels: requiredBoolean("allowNonCommercialModels"),
    defaultNvidiaModel: identifier("defaultNvidiaModel")!,
    modelByTask,
  };
}

export function cloneLlmProviderSettings(value: LlmProviderSettings): LlmProviderSettings {
  return { ...value, modelByTask: { ...value.modelByTask } };
}
