const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { WakeGate } = loadTs("src/notch-renderer/voice/wake-gate.ts");

const F = 256;
const SPEECH = 0.05;
const QUIET = 0.003;

const drive = (g, frames) => frames.map((rms) => g.feed(rms, F));

// 1. Speech burst then dip → one snapshot.
{
  const g = new WakeGate();
  const v = drive(g, [SPEECH, SPEECH, QUIET]); // 512ms burst ≥350, 256ms dip ≥250
  eq(v, ["idle", "idle", "snapshot"], "burst+dip snapshots");
}

// 2. Sub-minimum blip then dip → no snapshot (burst resets).
{
  const g = new WakeGate({ speechRms: 0.015, minBurstMs: 350, dipMs: 250, maxBurstMs: 1200, cooldownMs: 2000 });
  // one 256ms frame < 350ms min burst
  eq(drive(g, [SPEECH, QUIET, QUIET]), ["idle", "idle", "idle"], "blip discarded");
}

// 3. Long continuous speech hits maxBurst → snapshot without waiting for a dip.
{
  const g = new WakeGate();
  const v = drive(g, [SPEECH, SPEECH, SPEECH, SPEECH, SPEECH]); // 1280ms ≥ 1200
  ok(v.includes("snapshot"), "max burst snapshots");
}

// 4. Cooldown: after a snapshot, immediate speech is ignored until 2s pass.
{
  const g = new WakeGate();
  drive(g, [SPEECH, SPEECH, QUIET]); // snapshot fired
  const during = drive(g, [SPEECH, SPEECH, QUIET, SPEECH, SPEECH]); // 1280ms — inside 2000ms cooldown
  ok(!during.includes("snapshot"), "cooldown suppresses");
  // advance past cooldown with quiet frames, then a fresh burst works
  drive(g, [QUIET, QUIET, QUIET]); // clock now > cooldownUntil
  const after = drive(g, [SPEECH, SPEECH, QUIET]);
  ok(after.includes("snapshot"), "fires again after cooldown");
}

report("wake-gate");
