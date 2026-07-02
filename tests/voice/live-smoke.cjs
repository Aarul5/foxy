// MANUAL live smoke: real `claude -p` stream + parser + head-gate, no
// Electron. Prints time-to-first-delta and whether MAX_THINKING_TOKENS=0
// suppressed thinking. Run: node tests/voice/live-smoke.cjs
const { spawn } = require("child_process");
const { loadTs } = require("./esbuild-load.cjs");

const { StreamJsonParser } = loadTs("src/main/agent/voice/stream-parser.ts");
const { HeadGate } = loadTs("src/main/agent/voice/head-gate.ts");

const t0 = Date.now();
let firstDelta = 0;
let thinkingDeltas = 0;

const gate = new HeadGate({
  onText: (t) => process.stdout.write(t),
  onTone: (t) => console.log(`\n[tone captured: ${t}]`),
  onConfirm: (p) => console.log(`\n[CONFIRM captured: ${p}]`),
});
const parser = new StreamJsonParser((t, m) => {
  if (!firstDelta) {
    firstDelta = Date.now();
    console.log(`\n--- first delta at ${firstDelta - t0}ms ---`);
  }
  gate.feed(t, m);
});

const child = spawn(
  "claude",
  [
    "-p",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--model",
    "haiku",
    "--max-turns",
    "1",
  ],
  {
    shell: process.platform === "win32",
    windowsHide: true,
    env: { ...process.env, MAX_THINKING_TOKENS: "0" },
  },
);
child.stdout.on("data", (d) => {
  const s = d.toString();
  if (s.includes("thinking_delta")) thinkingDeltas++;
  parser.feed(s);
});
child.stderr.on("data", () => {});
child.on("close", (code) => {
  const env = parser.end();
  gate.end();
  console.log(`\n--- done: exit ${code}, total ${Date.now() - t0}ms ---`);
  console.log(
    `thinking_delta lines seen: ${thinkingDeltas} (0 = MAX_THINKING_TOKENS honored)`,
  );
  console.log(`envelope: ${JSON.stringify(env)}`);
});
child.stdin.write(
  "Reply with a [tone:warm] tag then two short sentences greeting Arul.",
);
child.stdin.end();
