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
  "foxy",
  "Foxy?",
  "foxy what's up",
  "foxy stop",
  "foxie",
];
const REJECT = [
  "",
  "   ",
  "hey",
  "hey fox news is on tonight",
  "the fox jumped over",
  "i was telling foxy about it yesterday and then", // not a prefix
  "hey foxy can you check my calendar and tell me about tomorrow", // >4 extra words = a sentence, next turn will catch it
  "you",  // whisper's silence hallucination
  "okay so hey foxy appears mid sentence here somewhere", // not a prefix
];

for (const t of ACCEPT) ok(matchWake(t), `accepts ${JSON.stringify(t)}`);
for (const t of REJECT) ok(!matchWake(t), `rejects ${JSON.stringify(t)}`);

// ─── wakeRemainder: ride-along questions route to the brain ────────────────
const { wakeRemainder } = loadTs("src/main/agent/voice/wake-matcher.ts");
eq(wakeRemainder("hey foxy"), "", "bare wake → empty remainder");
eq(wakeRemainder("Hey Foxy!"), "", "punctuated bare wake → empty");
eq(wakeRemainder("hey foxy what's new"), "what s new", "ride-along extracted");
eq(
  wakeRemainder("hey foxy are you there"),
  "are you there",
  "ride-along question extracted",
);
ok(wakeRemainder("the fox jumped over") === null, "no wake → null");
ok(
  wakeRemainder(
    "hey foxy can you check my calendar and tell me about tomorrow",
  ) === null,
  "sentence past the cap → null (not a wake window)",
);

report("wake-matcher");

