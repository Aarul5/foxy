const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { composeGreeting } = loadTs("src/main/agent/greeting/compose.ts");

const at = (h, m = 0) => {
  const d = new Date(2026, 6, 2, h, m); // local 2 Jul 2026
  return d;
};
const mtg = (h, m, title = "Standup") => ({ title, startAt: at(h, m).getTime() });

// 1. First of day, morning, meetings ahead → count + first time + offer.
{
  const t = composeGreeting(at(8, 30), [mtg(10, 0), mtg(14, 30)], true);
  ok(t.startsWith("Morning Arul"), `morning prefix (got: ${t})`);
  ok(t.includes("2 meetings"), "meeting count");
  ok(t.includes("10 AM"), `first meeting time (got: ${t})`);
  ok(t.toLowerCase().includes("what's new"), "rundown offer present");
}

// 2. First of day, no meetings → clear-runway phrasing.
{
  const t = composeGreeting(at(9, 0), [], true);
  ok(t.includes("no meetings today"), `clear runway (got: ${t})`);
}

// 3. Afternoon/evening prefixes.
{
  ok(composeGreeting(at(13, 0), [], true).startsWith("Afternoon Arul"), "afternoon");
  ok(composeGreeting(at(19, 0), [], true).startsWith("Evening Arul"), "evening");
}

// 4. All meetings already past → count only, no 'first at'.
{
  const t = composeGreeting(at(17, 0), [mtg(9, 0), mtg(11, 0)], true);
  ok(t.includes("2 meetings"), "count still stated");
  ok(!t.includes("next at") && !t.match(/first at/i), `no next when all past (got: ${t})`);
}

// 5. Mixed past/future → 'next at' the upcoming one.
{
  const t = composeGreeting(at(12, 0), [mtg(9, 0), mtg(15, 30)], true);
  ok(t.includes("next at 3:30 PM"), `next meeting picked (got: ${t})`);
}

// 6. Not first of day → short welcome back, no data, no offer.
{
  const t = composeGreeting(at(15, 0), [mtg(16, 0)], false);
  eq(t, "Welcome back.", "welcome back is minimal");
}

// 7. Singular form.
{
  const t = composeGreeting(at(8, 0), [mtg(9, 15)], true);
  ok(t.includes("1 meeting today") && !t.includes("1 meetings"), `singular (got: ${t})`);
  ok(t.includes("9:15 AM"), "minutes formatted");
}

report("greeting-compose");
