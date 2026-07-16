const fs = require("fs");
const path = require("path");
const { ok, report, ROOT } = require("./esbuild-load.cjs");

const main = fs.readFileSync(path.join(ROOT, "src/main/main.ts"), "utf8");
const python = fs.readFileSync(
  path.join(ROOT, "src/main/agent/voice/whisper/transcribe_server.py"),
  "utf8",
);
const shared = fs.readFileSync(
  path.join(ROOT, "src/shared/voice-orchestration.ts"),
  "utf8",
);
const builder = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).build;

ok(
  /audioWorkletCapture === true && flags\.streamingStt === true/.test(main),
  "streaming STT requires both independent capture and streaming flags",
);
ok(
  /new LiveVoiceFrameStream\(\{ maxFrames: 100, maxBytes: 131_072 \}\)/.test(main),
  "main uses an explicitly bounded live-frame bridge",
);
ok(
  /resolveStreamingSttWithBatchFallback/.test(main) &&
    /stream\.accumulator\.cancel\(\);\s*await handleFinalTranscript/s.test(main),
  "streaming success releases fallback audio without assembling full PCM",
);
ok(
  /stream\.accumulator\.finish\(\)/.test(main),
  "bounded current-turn batch fallback remains available",
);
ok(
  /VOICE_STT_ENDPOINT_HINT/.test(main) && /revision: event\.type === "revision"/.test(main),
  "partial stability feeds endpoint hints without transcript IPC",
);
ok(
  /interface VoiceSttEndpointHint/.test(shared),
  "STT endpoint hint is a shared typed metadata contract",
);

for (const command of [
  'kind == "initialize"',
  'kind == "health"',
  'kind == "start"',
  'kind == "audio"',
  'kind == "endpoint"',
  'kind == "cancel"',
  'kind == "shutdown"',
]) {
  ok(python.includes(command), `Python worker implements ${command}`);
}
ok(
  /np\.frombuffer\(decoded/.test(python) && !/tofile\(/.test(python),
  "primary framed worker consumes in-memory PCM and never writes it to disk",
);
ok(
  python.includes("MAX_FRAMES = 3000") && python.includes("MAX_LINE_BYTES = 4096"),
  "worker bounds turn audio and command lines",
);
ok(
  python.includes("LONG_TURN_PARTIAL_INTERVAL_FRAMES = 150"),
  "long streaming turns reduce growing-window partial inference churn",
);
ok(
  main.includes('ensureStreamingSttWarm("capture-selection")') &&
    main.includes('ensureStreamingSttWarm("bounded-retry"'),
  "an unavailable streaming provider arms batch fallback and bounded recovery",
);
ok(main.includes("pcm.length > 960_000"), "batch fallback accepts the 60-second turn bound");
ok(
  builder.extraResources.some(
    (entry) => entry.to === "voice/transcribe_server.py" &&
      entry.from.endsWith("transcribe_server.py"),
  ),
  "packaged app includes the framed worker",
);

report("streaming-stt-wiring");
