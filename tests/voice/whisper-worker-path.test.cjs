const fs = require("fs");
const path = require("path");
const { loadTs, ok, eq, report, ROOT } = require("./esbuild-load.cjs");
const {
  resolveWhisperWorkerPath,
  assertWhisperWorkerAvailable,
  describeWhisperSpawnFailure,
  describeWhisperExitFailure,
} = loadTs("src/main/agent/voice/whisper/worker-path.ts");

const packaged = resolveWhisperWorkerPath({
  isPackaged: true,
  resourcesPath: path.join("C:", "Program Files", "Foxy", "resources"),
  mainDir: path.join(ROOT, "dist", "main", "main"),
});
eq(
  packaged,
  path.join("C:", "Program Files", "Foxy", "resources", "voice", "transcribe_server.py"),
  "packaged worker resolves from resourcesPath",
);

const dev = resolveWhisperWorkerPath({
  isPackaged: false,
  resourcesPath: "unused",
  mainDir: path.join(ROOT, "dist", "main", "main"),
});
eq(
  dev,
  path.join(ROOT, "src", "main", "agent", "voice", "whisper", "transcribe_server.py"),
  "development worker resolves from the source tree",
);
assertWhisperWorkerAvailable(dev);
ok(true, "checked-in development worker exists");

let missing = "";
try {
  assertWhisperWorkerAvailable(path.join(ROOT, "missing-worker.py"));
} catch (error) {
  missing = String(error.message);
}
ok(missing.includes("missing") && missing.includes("Reinstall"), "missing worker error is actionable");

const noPython = describeWhisperSpawnFailure("python", Object.assign(new Error("not found"), { code: "ENOENT" }));
ok(noPython.message.includes("Install Python 3"), "missing Python has install guidance");
const noModule = describeWhisperExitFailure(1, "ModuleNotFoundError: No module named 'faster_whisper'");
ok(noModule.message.includes("faster-whisper"), "missing faster-whisper has install guidance");

const builder = fs.readFileSync(path.join(ROOT, "electron-builder.yml"), "utf8");
ok(
  builder.includes("src/main/agent/voice/whisper/transcribe_server.py") &&
    builder.includes("to: voice/transcribe_server.py"),
  "package copies the worker into resources",
);
const packageBuild = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
).build;
ok(
  packageBuild.extraResources.some(
    (entry) =>
      entry.from === "src/main/agent/voice/whisper/transcribe_server.py" &&
      entry.to === "voice/transcribe_server.py",
  ),
  "active package.json config copies the worker",
);
ok(
  packageBuild.extraResources.some(
    (entry) =>
      entry.from === "resources/kokoro-model" && entry.to === "kokoro-model",
  ),
  "active package.json config copies the Kokoro model",
);

report("whisper-worker-path");
