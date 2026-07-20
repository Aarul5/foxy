import type { LlmProviderSettings, LlmRouteTask } from "../../../../shared/llm-provider-settings";
import { NVIDIA_MODEL_CATALOG, getNvidiaModelProfile } from "./nvidia-model-catalog";
import type { LlmModelCapability, LlmModelProfile } from "./types";

export interface ModelRouteRequest {
  task: LlmRouteTask;
  requiredCapabilities?: LlmModelCapability[];
  preferLowLatency?: boolean;
  advisorRecommendation?: string;
}

export interface ModelRouteDecision {
  model: LlmModelProfile;
  reason: string;
}

const TASK_CAPABILITY: Partial<Record<LlmRouteTask, LlmModelCapability>> = {
  text: "text",
  reasoning: "reasoning",
  "tool-calling": "tool-calling",
  vision: "vision",
  video: "video",
  multilingual: "multilingual",
  "structured-output": "structured-output",
};

export function routeNvidiaModel(
  request: ModelRouteRequest,
  settings: LlmProviderSettings,
): ModelRouteDecision {
  const required = new Set(request.requiredCapabilities ?? []);
  const taskCapability = TASK_CAPABILITY[request.task];
  if (taskCapability) required.add(taskCapability);
  required.add("text");
  const eligible = (model: LlmModelProfile | undefined): model is LlmModelProfile =>
    !!model &&
    (settings.allowNonCommercialModels || model.licenseUse === "commercial-ok") &&
    [...required].every((capability) => model.capabilities.includes(capability));

  const explicit = settings.modelByTask[request.task];
  const advisor = request.advisorRecommendation;
  for (const [candidate, source] of [
    [explicit, "task override"],
    [advisor, "router recommendation"],
  ] as const) {
    const profile = candidate ? getNvidiaModelProfile(candidate) : undefined;
    if (eligible(profile)) return { model: profile, reason: source };
  }
  if (!settings.autoModelRouting) {
    const configured = getNvidiaModelProfile(settings.defaultNvidiaModel);
    if (eligible(configured)) return { model: configured, reason: "configured default" };
  }
  const scored = NVIDIA_MODEL_CATALOG
    .filter(eligible)
    .map((model) => {
      const strengthIndex = model.strengths.indexOf(request.task);
      return {
        model,
        score:
          (strengthIndex >= 0 ? 100 - strengthIndex : 0) +
          (request.preferLowLatency && model.latencyClass === "fast" ? 30 : 0),
      };
    })
    .sort((a, b) => b.score - a.score || a.model.id.localeCompare(b.model.id));
  if (!scored.length)
    throw new Error(`No NVIDIA model satisfies task '${request.task}' and required capabilities`);
  return { model: scored[0].model, reason: "capability route" };
}
