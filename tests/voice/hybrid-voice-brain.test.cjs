const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { HybridVoiceBrain } = loadTs("src/main/agent/llm/providers/hybrid-voice-brain.ts");

const base = {
  preference: "nvidia",
  nvidiaProfileId: "profile-1",
  allowCloudPromptData: true,
  allowAutomaticClaudeFallback: true,
  autoModelRouting: false,
  allowNonCommercialModels: false,
  defaultNvidiaModel: "z-ai/glm-5.2",
  modelByTask: {},
};

function fakeBrain(name, behavior = {}) {
  return {
    calls: [],
    busy: () => false,
    abort() { this.aborted = true; },
    dispose() {},
    async ask(prompt) {
      this.calls.push(prompt);
      if (behavior.error) throw behavior.error;
      return { text: name, sessionId: `${name}:session` };
    },
    async askStream(prompt, _sid, _model, _auth, onDelta) {
      this.calls.push(prompt);
      if (behavior.delta) onDelta(behavior.delta, 0);
      if (behavior.error) throw behavior.error;
      onDelta(name, 0);
      return { text: name, sessionId: `${name}:session` };
    },
  };
}

(async () => {
  const claude = fakeBrain("claude");
  const nvidia = fakeBrain("nvidia");
  const brain = new HybridVoiceBrain({ claude, nvidia, getSettings: () => base, nvidiaReady: () => true });
  eq((await brain.ask("Explain photosynthesis")).text, "nvidia", "normal consented conversation uses NVIDIA");
  eq((await brain.ask("What is on my calendar?")).text, "claude", "connector intent stays on Claude permission lane");

  const failedCloud = fakeBrain("nvidia", { error: Object.assign(new Error("down"), { category: "network" }) });
  const fallbackClaude = fakeBrain("claude");
  const fallback = new HybridVoiceBrain({ claude: fallbackClaude, nvidia: failedCloud, getSettings: () => base, nvidiaReady: () => true });
  eq((await fallback.ask("hello")).text, "claude", "pre-output cloud failure falls back to Claude");

  const partialCloud = fakeBrain("nvidia", { delta: "partial", error: new Error("late failure") });
  const noDuplicateClaude = fakeBrain("claude");
  const partial = new HybridVoiceBrain({ claude: noDuplicateClaude, nvidia: partialCloud, getSettings: () => base, nvidiaReady: () => true });
  let rejected = false;
  try { await partial.askStream("hello", undefined, undefined, undefined, () => {}); }
  catch { rejected = true; }
  ok(rejected, "failure after streaming output is surfaced instead of duplicating with fallback");
  eq(noDuplicateClaude.calls.length, 0, "Claude fallback does not duplicate partial cloud speech");

  const cancelled = fakeBrain("nvidia", { error: Object.assign(new Error("cancelled"), { category: "cancelled" }) });
  const cancelClaude = fakeBrain("claude");
  const cancelBrain = new HybridVoiceBrain({ claude: cancelClaude, nvidia: cancelled, getSettings: () => base, nvidiaReady: () => true });
  try { await cancelBrain.ask("stop"); } catch {}
  eq(cancelClaude.calls.length, 0, "cancellation never starts an automatic fallback");
  report("hybrid-voice-brain");
})().catch((error) => { console.error(error); process.exit(1); });
