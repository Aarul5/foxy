const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");

const { ensureRulesFile, readRules } = loadTs(
  "src/main/agent/voice/rules-file.ts",
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foxy-rules-"));
const p = path.join(dir, "FOXY-RULES.md");

// 1. Missing file → seeded (directories created too).
ensureRulesFile(p, "# Seed v1\n");
eq(fs.readFileSync(p, "utf-8"), "# Seed v1\n", "seeded on first run");

// 2. Existing file is NEVER overwritten — user edits survive updates.
fs.writeFileSync(p, "# My edited rules\n");
ensureRulesFile(p, "# Seed v2 (newer app version)\n");
eq(fs.readFileSync(p, "utf-8"), "# My edited rules\n", "edits preserved");

// 3. readRules returns content; empty string when missing (never throws).
eq(readRules(p), "# My edited rules\n", "reads content");
eq(readRules(path.join(dir, "nope.md")), "", "missing → empty, no throw");

// 4. Nested path — parent dirs created.
const nested = path.join(dir, "a", "b", "rules.md");
ensureRulesFile(nested, "x");
ok(fs.existsSync(nested), "nested dirs created");

fs.rmSync(dir, { recursive: true, force: true });
report("rules-file");
