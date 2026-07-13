const { loadTs, ok, report } = require("./esbuild-load.cjs");
const { needsShell } = loadTs("src/main/agent/voice/claude-exec.ts");

const SEP = String.fromCharCode(92); // backslash — avoids escape-layer bugs
const win = (...parts) => parts.join(SEP);

ok(!needsShell(win("C:", "Users", "x", ".local", "bin", "claude.exe")), "exe: no shell");
ok(!needsShell(win("C:", "x", "CLAUDE.EXE") + "  "), "case/space tolerant");
ok(needsShell(win("C:", "npm", "claude.cmd")), "cmd shim: shell");
ok(needsShell(win("C:", "npm", "claude.BAT")), "bat shim: shell");
ok(!needsShell("/usr/local/bin/claude"), "unix path: no shell");

report("claude-exec");
