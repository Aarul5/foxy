const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { DEFAULT_LLM_PROVIDER_SETTINGS } = loadTs("src/shared/llm-provider-settings.ts");
const { NVIDIA_MODEL_CATALOG } = loadTs("src/main/agent/llm/providers/nvidia-model-catalog.ts");
const { routeNvidiaModel } = loadTs("src/main/agent/llm/providers/model-router.ts");

eq(NVIDIA_MODEL_CATALOG.length, 5, "all requested NVIDIA models are catalogued");
const auto = { ...DEFAULT_LLM_PROVIDER_SETTINGS, autoModelRouting: true, modelByTask: {} };
eq(routeNvidiaModel({ task: "vision" }, auto).model.id, "google/diffusiongemma-26b-a4b-it", "vision routes to the fast commercial multimodal model");
eq(routeNvidiaModel({ task: "conversation", preferLowLatency: true }, auto).model.id, "google/diffusiongemma-26b-a4b-it", "low-latency conversation routes to DiffusionGemma");
const explicit = { ...auto, modelByTask: { reasoning: "nvidia/nemotron-3-ultra-550b-a55b" } };
eq(routeNvidiaModel({ task: "reasoning" }, explicit).model.id, "nvidia/nemotron-3-ultra-550b-a55b", "valid task override wins");
const minimax = NVIDIA_MODEL_CATALOG.find((model) => model.id === "minimaxai/minimax-m3");
eq(minimax.licenseUse, "non-commercial-evaluation", "MiniMax restriction is explicit");
ok(routeNvidiaModel({ task: "video" }, auto).model.id !== "minimaxai/minimax-m3", "non-commercial model is excluded by default");

report("nvidia-model-router");
