// "Hey Foxy" wake-phrase matcher over whisper transcripts. Pure. Accepts the
// phrase (and its common mishears) as the whole utterance or as a prefix with
// at most a few trailing words ("hey foxy are you there"); anything longer is
// a sentence the normal turn flow should handle, and anything else is noise.

const WAKE_FORMS = [
  "hey foxy",
  "hey foxey",
  "hey foxi",
  "hey foxie",
  "a foxy",
  "hey fox e",
  "heyfoxy",
  "hi foxy",
];

const MAX_TRAILING_WORDS = 4;

export function matchWake(text: string): boolean {
  const t = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return false;
  for (const form of WAKE_FORMS) {
    if (t === form) return true;
    if (t.startsWith(form + " ")) {
      const trailing = t
        .slice(form.length)
        .trim()
        .split(" ")
        .filter(Boolean).length;
      if (trailing <= MAX_TRAILING_WORDS) return true;
    }
  }
  return false;
}
