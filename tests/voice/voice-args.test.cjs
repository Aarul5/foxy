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
{
  const a = buildVoiceArgs({ ...base, stream: true, inputStream: true });
  const i = a.indexOf("--input-format");
  eq(a[i + 1], "stream-json", "persistent lane accepts stream-json user input");
}
{
  let error;
  try {
    buildVoiceArgs({ ...base, inputStream: true });
  } catch (caught) {
    error = caught;
  }
  ok(error?.message.includes("requires stream output"), "stream input cannot be misconfigured with batch output");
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

// 4. Foxy sessions load their app-owned authorization hooks via a settings FILE path — inline JSON gets
// its quotes eaten by cmd.exe under shell:true ("Invalid JSON provided to
// --settings", live-hit). A bare path survives shell joining.
{
  const a = buildVoiceArgs({ ...base, settingsPath: "C:/x/claude-settings.json" });
  const i = a.indexOf("--settings");
  ok(i >= 0, "--settings present");
  eq(a[i + 1], "C:/x/claude-settings.json", "file path, never inline JSON");
  ok(!a.some((x) => x.includes("{")), "no raw JSON anywhere in argv");
}
{
  const a = buildVoiceArgs({ ...base, settingsPath: "C:/x/s.json", stream: true });
  ok(a.indexOf("--settings") >= 0, "streaming turns use the same policy file");
}

// 5. An authorized turn exposes exactly one registered tool. Normal turns do
//    not carry an allowlist, and dangerous built-ins remain denied.
{
  const a = buildVoiceArgs({
    ...base,
    allowedTools: ["mcp__test__write"],
    disallowedTools: ["mcp__test__other_write"],
  });
  const i = a.indexOf("--tools");
  eq(a[i + 1], "mcp__test__write", "authorized turn allowlists one exact tool");
  const denied = a[a.indexOf("--disallowed-tools") + 1];
  ok(denied.includes("mcp__test__other_write"), "other write stays denied");
  ok(denied.includes("Bash") && denied.includes("Write"), "dangerous built-ins always denied");
}
{
  const a = buildVoiceArgs(base);
  ok(!a.includes("--tools"), "normal turn has no write allowlist");
}
{
  const a = buildVoiceArgs(base);
  ok(a.indexOf("--settings") < 0, "no settingsPath → flag omitted");
}

report("voice-args");
