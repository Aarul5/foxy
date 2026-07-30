const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const {
  initialSessionProjection,
} = loadTs("src/main/agent/session-v3/state.ts");
const { buildV3ContextView } = loadTs(
  "src/main/agent/session-v3/context-view.ts",
);

const base = initialSessionProjection("session-context-1");
const state = {
  ...base,
  lastOffset: 42,
  turn: {
    ...base.turn,
    activeTurnId: "turn-current",
    contentRef: "user-current-ref",
  },
  assistantHistory: {
    "utterance-heard": {
      turnId: "turn-1",
      generationId: 1,
      utteranceId: "utterance-heard",
      sourceTextRef: "source-secret-1",
      sourceTextHash: "a".repeat(64),
      textLength: 20,
      heardTextEnd: 20,
      heardPrefixRef: "heard-full-ref",
      unheardRef: null,
      highestContiguousSample: 1_000,
      confirmedThroughSample: 1_000,
      confidence: "device_ack",
      status: "heard",
      reason: "complete",
    },
    "utterance-interrupted": {
      turnId: "turn-2",
      generationId: 2,
      utteranceId: "utterance-interrupted",
      sourceTextRef: "source-secret-2",
      sourceTextHash: "b".repeat(64),
      textLength: 30,
      heardTextEnd: 12,
      heardPrefixRef: "heard-prefix-ref",
      unheardRef: "unheard-secret-ref",
      highestContiguousSample: 620,
      confirmedThroughSample: 500,
      confidence: "scheduler_estimate",
      status: "interrupted",
      reason: "confirmed_interruption",
    },
    "utterance-unheard": {
      turnId: "turn-3",
      generationId: 3,
      utteranceId: "utterance-unheard",
      sourceTextRef: "source-secret-3",
      sourceTextHash: "c".repeat(64),
      textLength: 10,
      heardTextEnd: 0,
      heardPrefixRef: null,
      unheardRef: "unheard-all-ref",
      highestContiguousSample: 0,
      confirmedThroughSample: 0,
      confidence: "unknown",
      status: "unheard",
      reason: "device_loss",
    },
  },
};

const view = buildV3ContextView(state);
eq(
  view.currentUserTurn,
  { turnId: "turn-current", contentRef: "user-current-ref" },
  "context includes the exact committed current user reference",
);
eq(
  view.assistantItems.map((item) => item.contentRef),
  ["heard-full-ref", "heard-prefix-ref", null],
  "context includes full/heard-prefix references and excludes unheard text",
);
const serialized = JSON.stringify(view);
ok(
  !serialized.includes("source-secret") &&
    !serialized.includes("unheard-secret") &&
    !serialized.includes("unheard-all"),
  "provider context never exposes source or generated-but-unheard references",
);
eq(
  buildV3ContextView(state, 1).assistantItems.map((item) => item.utteranceId),
  ["utterance-unheard"],
  "context history is deterministically bounded",
);

report("v3-context-repair");
