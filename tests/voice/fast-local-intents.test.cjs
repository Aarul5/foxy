const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { matchFastLocalIntent } = loadTs("src/main/agent/voice/intents.ts");
const { VoiceSession } = loadTs("src/main/agent/voice/voice-session.ts");

const now = new Date(2026, 6, 16, 12, 34, 0);
eq(
  matchFastLocalIntent("What is the time?", now),
  { id: "local-time", response: "[tone:neutral] It's 12:34 PM." },
  "exact time query resolves from the local clock",
);
ok(matchFastLocalIntent("what's today's date", now).response.includes("Thursday, July 16"), "date query includes local weekday and date");
eq(matchFastLocalIntent("what day is it", now).id, "local-day", "day query is local");
for (const query of [
  "what time is my meeting",
  "what timezone am I in",
  "what was the date of the launch",
  "explain time complexity",
]) {
  eq(matchFastLocalIntent(query, now), null, `ambiguous/tool query is not intercepted: ${query}`);
}

(async () => {
  const spoken = [];
  const intents = [];
  let brainCalls = 0;
  const session = new VoiceSession({
    speak: (text, outOfBand, thenRecord) => spoken.push({ text, outOfBand, thenRecord }),
    stopSpeaking: () => {},
    permissions: {
      hasPending: () => false,
      approveSelected: () => {},
      denySelected: () => {},
      deferSelected: () => {},
    },
    resolve: () => {},
    now: () => now,
    onFastIntent: (intent) => intents.push(intent),
    brain: {
      ask: async () => {
        brainCalls++;
        return { text: "model" };
      },
      askStream: async () => {
        brainCalls++;
        return { text: "model" };
      },
    },
  });
  await session.handleUtterance("what is the time");
  eq(brainCalls, 0, "local time never starts the model or MCP transport");
  eq(intents, ["local-time"], "fast intent is observable without transcript content");
  eq(spoken[0].thenRecord, true, "fast answer preserves conversational follow-up listening");
  report("fast-local-intents");
})();
