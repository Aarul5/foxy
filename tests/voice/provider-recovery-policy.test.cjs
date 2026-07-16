const { loadTs, eq, report } = require("./esbuild-load.cjs");
const { canRunProviderRecoveryProbe } = loadTs(
  "src/main/agent/voice/providers/provider-recovery-policy.ts",
);

eq(canRunProviderRecoveryProbe("idle"), true, "idle is a safe recovery gap");
eq(
  canRunProviderRecoveryProbe("listening"),
  true,
  "continuous hands-free listening cannot starve circuit recovery",
);
eq(
  canRunProviderRecoveryProbe("interrupted"),
  true,
  "interrupted state can recover before the next turn",
);
eq(canRunProviderRecoveryProbe("thinking"), false, "probe never competes with LLM work");
eq(canRunProviderRecoveryProbe("speaking"), false, "probe never overlaps audible playback");
eq(
  canRunProviderRecoveryProbe("executing_tool"),
  false,
  "probe never competes with tool execution",
);

report("provider-recovery-policy");
