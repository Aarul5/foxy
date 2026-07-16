const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { routeWakeTranscript } = loadTs("src/main/agent/voice/wake-route.ts");

// idle: today's semantics
eq(routeWakeTranscript("hey foxy", "idle"), { kind: "wake" }, "idle bare wake");
eq(
  routeWakeTranscript("hey foxy what's new", "idle"),
  { kind: "ask", text: "what s new" },
  "idle ride-along",
);
eq(routeWakeTranscript("random chatter", "idle"), { kind: "ignore" }, "idle noise");
eq(
  routeWakeTranscript("stop", "idle"),
  { kind: "ignore" },
  "idle 'stop' is noise (nothing to stop)",
);

// speaking: command semantics
eq(routeWakeTranscript("stop", "speaking"), { kind: "stop" }, "stop cuts playback");
eq(routeWakeTranscript("Stop it.", "speaking"), { kind: "stop" }, "stop variants");
eq(
  routeWakeTranscript("hey foxy", "speaking"),
  { kind: "stop-then-mic" },
  "bare wake mid-speech = shut up and listen",
);
eq(
  routeWakeTranscript("hey foxy no tomorrow's meetings", "speaking"),
  { kind: "stop-then-ask", text: "no tomorrow s meetings" },
  "correction mid-speech",
);
eq(
  routeWakeTranscript("and then the quarterly numbers came in", "speaking"),
  { kind: "ignore" },
  "Foxy's own speech (echo) ignored",
);
eq(routeWakeTranscript("", "speaking"), { kind: "ignore" }, "empty ignored");
eq(
  routeWakeTranscript("no, use the next quarter", "speaking", "full"),
  { kind: "stop-then-ask", text: "no, use the next quarter" },
  "qualified full duplex accepts arbitrary correction without wake prefix",
);
eq(
  routeWakeTranscript("no, use the next quarter", "speaking", "half"),
  { kind: "ignore" },
  "half duplex never accepts arbitrary playback speech",
);

// speaking: whisper-mishear + lenient stop (playback only)
eq(
  routeWakeTranscript("I'm gonna help stop", "speaking"),
  { kind: "stop" },
  "misheard 'hey foxy stop' still stops (short + contains stop)",
);
eq(
  routeWakeTranscript("foxy stop", "speaking"),
  { kind: "stop" },
  "'foxy stop' stops directly",
);
eq(
  routeWakeTranscript("hey foxy stop", "speaking"),
  { kind: "stop" },
  "wake-prefixed stop is a stop, not a ride-along ask",
);
eq(
  routeWakeTranscript("please cancel that now", "speaking"),
  { kind: "stop" },
  "short cancel sentence stops",
);
eq(
  routeWakeTranscript(
    "and then we need to stop by the store after the meeting today",
    "speaking",
  ),
  { kind: "ignore" },
  "long sentence containing stop is ignored (echo safety)",
);
eq(
  routeWakeTranscript("I'm gonna help stop", "idle"),
  { kind: "ignore" },
  "lenient stop is playback-only",
);

report("wake-route");
