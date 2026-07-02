// abort() must actually end a streaming turn — including on Windows where
// shell:true wraps the child in cmd.exe and a plain kill() leaves the
// grandchild streaming (Foxy would keep talking after "stop").
const path = require("path");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceBrain } = loadTs("src/main/agent/voice/brain.ts");

const FAKE = `node "${path.join(__dirname, "fake-claude.cjs")}"`;
const mkBrain = () =>
  new VoiceBrain({
    command: FAKE,
    cwd: process.cwd(),
    writeTools: [],
    mcpConfigPath: "C:/unused/mcp.json",
    system: "SYS",
    model: "haiku",
    timeoutMs: 8000,
  });

(async () => {
  // 1. Normal streaming turn resolves with deltas + envelope (sanity).
  {
    const deltas = [];
    const r = await mkBrain().askStream("hello", undefined, undefined, false, (t) =>
      deltas.push(t),
    );
    eq(deltas, ["Hello ", "world."], "deltas stream through");
    eq(r.sessionId, "fake-sess", "envelope resolves");
  }

  // 2. abort() mid-stream → the turn REJECTS promptly (never resolves with a
  //    late reply), even though the fake sleeps 5s before finishing.
  {
    process.env.FAKE_MODE = "slow";
    const brain = mkBrain();
    const t0 = Date.now();
    let rejected = false;
    let resolved = false;
    const p = brain
      .askStream("q", undefined, undefined, false, () => brain.abort())
      .then(
        () => (resolved = true),
        () => (rejected = true),
      );
    await p;
    const ms = Date.now() - t0;
    ok(rejected && !resolved, "aborted turn rejects (no late resolve)");
    ok(ms < 3000, `abort is prompt (took ${ms}ms, fake sleeps 5000ms)`);
    delete process.env.FAKE_MODE;
  }

  // 3. Same semantic for the batch ask(): abort mid-turn → rejection.
  {
    process.env.FAKE_MODE = "slow";
    const brain = mkBrain();
    let rejected = false;
    const p = brain.ask("q").then(
      () => {},
      () => (rejected = true),
    );
    setTimeout(() => brain.abort(), 300); // during the fake's 5s sleep
    await p;
    ok(rejected, "aborted batch ask() rejects");
    delete process.env.FAKE_MODE;
  }

  report("brain-abort");
})();
