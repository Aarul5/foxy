// Compile a repo TS module to CJS via esbuild and require() it. Shared by all
// voice harnesses (the repo has no test framework; this mirrors its ad-hoc
// verify-harness pattern, made permanent).
const { buildSync } = require("esbuild");
const path = require("path");
const fs = require("fs");
const os = require("os");

const cwdRoot = process.cwd();
const ROOT = fs.existsSync(path.join(cwdRoot, "package.json"))
  ? cwdRoot
  : path.resolve(__dirname, "..", "..");

function loadTs(relPath) {
  const out = path.join(
    os.tmpdir(),
    `foxy-test-${relPath.replace(/[\\/]/g, "_")}.cjs`,
  );
  buildSync({
    entryPoints: [path.join(ROOT, relPath)],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: out,
    external: ["electron", "kokoro-js", "@huggingface/transformers"],
  });
  delete require.cache[out];
  const mod = require(out);
  fs.rmSync(out, { force: true });
  return mod;
}

let passed = 0;
let failed = 0;
function ok(cond, msg) {
  if (cond) passed++;
  else {
    failed++;
    console.log("  ✗", msg);
  }
}
function eq(a, b, msg) {
  ok(
    JSON.stringify(a) === JSON.stringify(b),
    `${msg} — got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`,
  );
}
function report(name) {
  console.log(`${failed === 0 ? "✓ PASS" : "✗ FAIL"} ${name} — ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

module.exports = { loadTs, ok, eq, report, ROOT };
