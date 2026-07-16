const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { VoiceDiagnostics, redactDiagnosticMetadata } = loadTs(
  "src/main/agent/voice/observability/voice-diagnostics.ts",
);

let now = 1000;
const diagnostics = new VoiceDiagnostics({ now: () => now, maxTraces: 2 });
diagnostics.recordProviderState({
  providerId: "openai-realtime-stt",
  kind: "stt",
  locality: "cloud",
  runtimeState: "warm",
  circuitState: "closed",
  consecutiveFailures: 0,
  lastHealth: { state: "healthy" },
});
diagnostics.recordProviderTelemetry({
  providerId: "openai-realtime-stt",
  kind: "stt",
  locality: "cloud",
  operation: "stt",
  outcome: "success",
  traceId: "trace-1",
  sessionId: "session-1",
  turnId: 1,
  generation: 0,
  elapsedMs: 250,
  firstOutputMs: 100,
  outputCount: 4,
  lateOutputCount: 0,
  usage: { bytesSent: 128, bytesReceived: 64, audioInputMs: 900, costMicros: 7 },
  transcript: "must never be retained",
});
diagnostics.recordSelection({ kind: "stt", providerId: "openai-realtime-stt", locality: "cloud", traceId: "trace-1", turnId: 1, reason: "latency 250ms" });
diagnostics.recordFallback("stt", "network timeout token=secret");
diagnostics.recordAudio({ duplexMode: "full", duplexReason: "headset qualified", deviceLabel: "Office Mic", inputRouting: "paired-output-group", echoCancellation: true, headset: true, speakerUnderrun: true });
diagnostics.recordState({ traceId: "trace-1", sessionId: "session-1", turnId: 1, generation: 0, state: "speaking" });
diagnostics.recordAnomaly("privacy");

let snapshot = diagnostics.snapshot();
eq(snapshot.providers[0].bytesSent, 128, "cloud byte usage is observable without payload content");
eq(snapshot.providers[0].audioMs, 900, "cloud duration is aggregated numerically");
eq(snapshot.providers[0].costMicros, 7, "provider cost is content-free telemetry");
ok(!JSON.stringify(snapshot).includes("must never"), "unknown content fields are never retained");
ok(!JSON.stringify(snapshot).includes("secret"), "fallback metadata is redacted");
eq(snapshot.audio.duplexMode, "full", "duplex diagnostics are visible");
eq(snapshot.audio.speakerUnderruns, 1, "speaker underruns are counted");
eq(snapshot.audio.inputRouting, "paired-output-group", "microphone routing is visible without exposing device identifiers to audit");
eq(snapshot.counters.privacyAnomalies, 1, "privacy anomalies have a dedicated content-free counter");
ok(snapshot.lastTurn.spans.some((span) => span.stage === "stt.first_output"), "last-turn waterfall exposes first output latency");

ok(!diagnostics.enableDiagnosticMode(false), "diagnostic mode requires an explicit user action");
ok(diagnostics.enableDiagnosticMode(true, 60_000), "explicit local diagnostic mode starts");
ok(diagnostics.snapshot().diagnosticMode.active, "diagnostic mode exposes its active status");
now += 60_001;
ok(!diagnostics.snapshot().diagnosticMode.active, "diagnostic mode expires automatically");

for (let turn = 2; turn <= 4; turn++) {
  now += 1;
  diagnostics.recordSpan({ traceId: `trace-${turn}`, sessionId: "session-1", turnId: turn, generation: 0 }, "thinking", turn * 10);
}
eq(diagnostics.snapshot().lastTurn.traceId, "trace-4", "latest bounded waterfall is selected");

const redacted = redactDiagnosticMetadata("Bearer abc.123 me@example.com C:\\Users\\me\\key.txt https://x.test/?token=hello");
ok(!redacted.includes("abc.123") && !redacted.includes("example.com") && !redacted.includes("key.txt") && !redacted.includes("hello"), "tokens, emails, paths, and query secrets are redacted");

report("voice-diagnostics");
