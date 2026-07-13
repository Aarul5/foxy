const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { buildVoiceArgs } = loadTs("src/main/agent/voice/brain.ts");

const base = {
  mcpConfigPath: "C:/x/mcp.json",
  system: "SYS",
  model: "haiku",
  maxTurns: 12,
};

// 1. Batch mode unchanged: plain json output, no stream flags.
{
  const a = buildVoiceArgs(base);
  ok(a.includes("json") && !a.includes("stream-json"), "batch keeps json format");
  ok(!a.includes("--include-partial-messages"), "no partial flag in batch");
  ok(!a.includes("--verbose"), "no verbose in batch");
}

// 2. stream:true → stream-json + partial messages + verbose (CLI requires it).
{
  const a = buildVoiceArgs({ ...base, stream: true });
  const i = a.indexOf("--output-format");
  eq(a[i + 1], "stream-json", "stream format");
  ok(a.includes("--include-partial-messages"), "partial messages on");
  ok(a.includes("--verbose"), "verbose on (required by CLI)");
}

// 3. Everything else (deny list, resume, system) identical in both modes.
{
  const b = buildVoiceArgs({ ...base, sessionId: "s1", disallowedTools: ["X"] });
  const s = buildVoiceArgs({ ...base, sessionId: "s1", disallowedTools: ["X"], stream: true });
  const strip = (a) =>
    a.filter(
      (x, i) =>
        !["--output-format", "stream-json", "json", "--include-partial-messages", "--verbose"].includes(x) &&
        a[i - 1] !== "--output-format",
    );
  eq(strip(s), strip(b), "non-format args identical");
}

// 4. Foxy sessions are hook-free: the owner's global Claude Code hooks polluted
// headless turns (verification-gate JSON spoken as replies, drdr workflow
// injection overriding the persona → "I don't have calendar access").
{
  const a = buildVoiceArgs(base);
  const i = a.indexOf("--settings");
  ok(i >= 0, "--settings present");
  eq(
    JSON.parse(a[i + 1]),
    { disableAllHooks: true },
    "hooks disabled for voice turns",
  );
}
{
  const a = buildVoiceArgs({ ...base, stream: true });
  ok(a.indexOf("--settings") >= 0, "streaming turns hook-free too");
}

report("voice-args");

