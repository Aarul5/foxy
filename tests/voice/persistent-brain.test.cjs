const path = require("path");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceBrain } = loadTs("src/main/agent/voice/brain.ts");

const fake = path.join(__dirname, "fake-claude-persistent.cjs");
const events = [];
const brain = new VoiceBrain({
  command: process.execPath,
  commandArgsPrefix: [fake],
  shell: false,
  cwd: process.cwd(),
  writeTools: ["mcp__test__write"],
  readTools: ["mcp__test__read"],
  mcpConfigPath: "C:/unused/mcp.json",
  settingsPath: "C:/unused/settings.json",
  system: "SYS",
  model: "haiku",
  maxTurns: 4,
  timeoutMs: 2_000,
  persistentStreaming: true,
  onPersistentLaneEvent: (event) => events.push(event),
});

const pidOf = (text) => Number(/pid=(\d+)/.exec(text)?.[1]);

(async () => {
  const firstDeltas = [];
  const first = await brain.askStream(
    "one",
    undefined,
    "haiku",
    undefined,
    (text) => firstDeltas.push(text),
  );
  const secondDeltas = [];
  const second = await brain.askStream(
    "two",
    first.sessionId,
    "haiku",
    undefined,
    (text) => secondDeltas.push(text),
  );
  ok(Number.isSafeInteger(pidOf(first.text)), "persistent fixture exposes its process id");
  eq(pidOf(second.text), pidOf(first.text), "two normal turns reuse one Claude process");
  ok(second.text.includes("turn=2"), "second JSONL message is a second turn on the lane");
  eq(firstDeltas, ["reply-1"], "first persistent turn streams deltas");
  eq(secondDeltas, ["reply-2"], "second persistent turn gets a fresh parser/index");
  eq(events.filter((event) => event === "started").length, 1, "one reusable lane starts");
  eq(events.filter((event) => event === "reused").length, 1, "second turn reports lane reuse");

  let aborted = false;
  const slow = brain
    .askStream("slow", second.sessionId, "haiku", undefined, () => {})
    .catch(() => {
      aborted = true;
    });
  setTimeout(() => brain.abort(), 30);
  await slow;
  ok(aborted, "barge-in rejects an active persistent turn immediately");

  let failed = false;
  await brain
    .askStream("exit", second.sessionId, "haiku", undefined, () => {})
    .catch(() => {
      failed = true;
    });
  ok(failed, "unexpected persistent process exit rejects the active turn");
  eq(events.filter((event) => event === "stopped").length, 1, "barge-in reports an intentional lane stop");
  eq(events.filter((event) => event === "failed").length, 1, "unexpected lane exit is observable separately");
  brain.dispose();
  report("persistent-brain");
})();
