// Run every *.test.cjs in this directory; exit non-zero if any fails.
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const files = fs
  .readdirSync(__dirname)
  .filter((f) => f.endsWith(".test.cjs"))
  .sort();
let bad = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], {
    stdio: "inherit",
  });
  if (r.status !== 0) bad++;
}
console.log(bad === 0 ? `\nAll ${files.length} harnesses passed` : `\n${bad}/${files.length} harnesses FAILED`);
process.exit(bad === 0 ? 0 : 1);
