const { loadTs, ok, eq, report } = require("./esbuild-load.cjs");
const { matchWake } = loadTs("src/main/agent/voice/wake-matcher.ts");

const ACCEPT = [
  "hey foxy",
  "Hey Foxy!",
  "hey foxy.",
  "hey foxey",
  "hey foxi",
  "hey foxie",
  "a foxy",
  "hey fox e",
  "heyfoxy",
  "hi foxy",
  "hey foxy are you there", // ≤4 extra words after the phrase
  "hey foxy what's up",
];
const REJECT = [
  "",
  "   ",
  "hey",
  "foxy",
  "hey fox news is on tonight",
  "the fox jumped over",
  "i was telling foxy about it yesterday and then", // not a prefix
  "hey foxy can you check my calendar and tell me about tomorrow", // >4 extra words = a sentence, next turn will catch it
  "you",  // whisper's silence hallucination
  "okay so hey foxy appears mid sentence here somewhere", // not a prefix
];

for (const t of ACCEPT) ok(matchWake(t), `accepts ${JSON.stringify(t)}`);
for (const t of REJECT) ok(!matchWake(t), `rejects ${JSON.stringify(t)}`);

report("wake-matcher");
