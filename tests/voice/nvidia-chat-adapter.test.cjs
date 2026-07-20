const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  NvidiaChatAdapter,
  buildNvidiaPayload,
  validateNvidiaCredential,
} = loadTs("src/main/agent/llm/providers/nvidia-chat-adapter.ts");

(async () => {
  const nemotron = buildNvidiaPayload({
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    messages: [{ role: "user", content: "hello" }],
    reasoning: true,
  }, true);
  eq(nemotron.reasoning_budget, 16384, "Nemotron reasoning budget is normalized");
  eq(nemotron.chat_template_kwargs.enable_thinking, true, "Nemotron thinking extension is normalized");
  const diffusion = buildNvidiaPayload({
    model: "google/diffusiongemma-26b-a4b-it",
    messages: [{ role: "user", content: "hello" }],
  }, false);
  eq(diffusion.max_tokens, 4096, "DiffusionGemma model-specific token limit applies");

  const observed = [];
  const secret = "test-secret-never-log";
  const sse = [
    'data: {"choices":[{"delta":{"reasoning_content":"private thought"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"there"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ].join("");
  const adapter = new NvidiaChatAdapter({
    resolveProfile: () => ({ apiKey: secret }),
    defaultModel: () => "z-ai/glm-5.2",
    fetchImpl: async (_url, init) => {
      observed.push(init);
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  let spoken = "";
  let reasoning = "";
  for await (const event of adapter.stream({
    model: "z-ai/glm-5.2",
    messages: [{ role: "user", content: "hi" }],
  }, new AbortController().signal)) {
    if (event.type === "text-delta") spoken += event.text;
    if (event.type === "reasoning-delta") reasoning += event.text;
  }
  eq(spoken, "Hello there", "SSE text deltas stream in order");
  eq(reasoning, "private thought", "reasoning is a separate non-speakable event");
  ok(observed[0].headers.Authorization === `Bearer ${secret}`, "credential is sent only as bearer header");
  ok(!observed[0].body.includes(secret), "credential is absent from request body");

  const invalid = await validateNvidiaCredential({}, "bad", new AbortController().signal,
    async () => new Response("", { status: 401 }));
  eq(invalid.reason, "authentication", "credential validation categorizes authentication failure");
  const unsafeEndpoint = await validateNvidiaCredential(
    { endpoint: "https://attacker.example/v1" }, "never-send", new AbortController().signal,
    async () => { throw new Error("fetch must not run"); },
  );
  eq(unsafeEndpoint.reason, "configuration", "credential cannot be sent to an unapproved endpoint host");

  const controller = new AbortController();
  controller.abort();
  let cancelled = false;
  const cancelling = new NvidiaChatAdapter({
    resolveProfile: () => ({ apiKey: "mock" }),
    defaultModel: () => "z-ai/glm-5.2",
    fetchImpl: async (_url, init) => {
      if (init.signal.aborted) throw new DOMException("Aborted", "AbortError");
      return new Response("", { status: 200 });
    },
  });
  try {
    await cancelling.complete({ model: "z-ai/glm-5.2", messages: [] }, controller.signal);
  } catch (error) { cancelled = error.category === "cancelled"; }
  ok(cancelled, "abort is normalized as cancellation and never fallback-worthy");
  report("nvidia-chat-adapter");
})().catch((error) => { console.error(error); process.exit(1); });
