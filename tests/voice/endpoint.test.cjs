const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { EndpointDetector, DEFAULT_ENDPOINT } = loadTs(
  "src/notch-renderer/voice/endpoint.ts",
);

const F = 256; // recorder frame ms (4096 samples @ 16kHz)
const SPEECH = 0.05; // above default 0.015 threshold
const QUIET = 0.003;

const drive = (d, frames) => {
  let verdict = "continue";
  for (const rms of frames) verdict = d.feed(rms, F);
  return verdict;
};

// 1. Speech then sustained silence → send (endpoint found).
{
  const d = new EndpointDetector();
  // ~1s speech (4 frames) then 3 quiet frames (768ms < 900ms silence)
  eq(drive(d, [SPEECH, SPEECH, SPEECH, SPEECH, QUIET, QUIET, QUIET]), "continue", "3 quiet frames (768ms) not yet");
  eq(d.feed(QUIET, F), "send", "4th quiet frame (1024ms) → send");
}

// 2. Silence before any speech never SENDS — it cancels at the bail-out
// (dead-air fix: a wake trigger where the user already said everything).
{
  const d = new EndpointDetector();
  eq(drive(d, Array(19).fill(QUIET)), "continue", "silence under 5s waits");
  eq(d.feed(QUIET, 256), "cancel", "5s of dead air cancels, never sends");
}

// 3. Short blip (<600ms speech) then silence → still waiting.
{
  const d = new EndpointDetector();
  eq(drive(d, [SPEECH, QUIET, QUIET, QUIET, QUIET, QUIET]), "continue", "256ms blip below minSpeech");
}

// 4. Speech resumes mid-silence → silence run resets.
{
  const d = new EndpointDetector();
  drive(d, [SPEECH, SPEECH, SPEECH]); // 768ms speech ≥ 600
  drive(d, [QUIET, QUIET]); // 512ms silence
  eq(d.feed(SPEECH, F), "continue", "resumed speech resets silence");
  eq(drive(d, [QUIET, QUIET, QUIET]), "continue", "768ms again not enough");
  eq(d.feed(QUIET, F), "send", "silence completes after resume");
}

// 5. Max turn cap → send even while still talking.
{
  const d = new EndpointDetector();
  const frames = Math.ceil(DEFAULT_ENDPOINT.maxTurnMs / F); // 59 frames ≥ 15s
  eq(drive(d, Array(frames).fill(SPEECH)), "send", "15s cap fires");
}

// ─── no-speech bail-out: dead-air recordings cancel instead of hanging ─────
{
  const d = new EndpointDetector();
  let v = "continue";
  for (let i = 0; i < 20 && v === "continue"; i++) v = d.feed(0.003, 256);
  eq(v, "cancel", "pure silence cancels (~5s), never sends");
}
{
  const d = new EndpointDetector();
  for (let i = 0; i < 18; i++) d.feed(0.003, 256); // 4.6s silence
  d.feed(0.05, 256); // speech arrives just in time
  const after = d.feed(0.003, 256);
  ok(after !== "cancel", "speech before the bail-out keeps the turn alive");
}

report("endpoint");

