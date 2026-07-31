const assert = require("assert");
const { loadTs } = require("./esbuild-load.cjs");

const {
  GenerationQuarantine,
  VoiceGenerationSupersededError,
  isVoiceGenerationSupersededError,
} = loadTs(
  "src/main/agent/voice/orchestration/generation-quarantine.ts",
);

let generation = 4;
const events = [];
const quarantine = new GenerationQuarantine({
  currentGeneration: () => generation,
  onQuarantine: (event) => events.push(event),
});

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  PASS ${name}`);
};

check("captures the active generation", () => {
  assert.strictEqual(quarantine.capture(), 4);
});

check("delivers a current result", () => {
  assert.strictEqual(quarantine.deliver(4, "tool-result", () => "ok"), "ok");
});

generation = 5;
check("drops a late stream callback without throwing", () => {
  assert.strictEqual(quarantine.accept(4, "brain-stream-delta"), false);
});

check("rejects an old non-cancellable result", () => {
  assert.throws(
    () => quarantine.assertCurrent(4, "tool-result"),
    VoiceGenerationSupersededError,
  );
});

check("never invokes a stale delivery callback", () => {
  let invoked = false;
  assert.throws(() =>
    quarantine.deliver(4, "late-cloud-frame", () => {
      invoked = true;
    }),
  );
  assert.strictEqual(invoked, false);
});

check("records metadata without content", () => {
  assert.deepStrictEqual(events[0], {
    capturedGeneration: 4,
    currentGeneration: 5,
    source: "brain-stream-delta",
  });
  assert.strictEqual(quarantine.quarantinedCount(), 3);
});

check("identifies superseded errors across module boundaries", () => {
  assert.strictEqual(
    isVoiceGenerationSupersededError({ code: "VOICE_GENERATION_SUPERSEDED" }),
    true,
  );
  assert.strictEqual(isVoiceGenerationSupersededError(new Error("no")), false);
});

console.log(`generation-quarantine: ${passed} passed`);
