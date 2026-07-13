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
  // Bare name too (owner ask) — shorter word, slightly looser trigger accepted.
  "foxy",
  "foxi",
  "foxie",
  "foxey",
];

const MAX_TRAILING_WORDS = 4;

/** Normalized remainder after the wake phrase, or null if no wake match.
 *  "" = bare wake ("hey foxy") → ack + listen; non-empty = a ride-along ask
 *  ("hey foxy what's new" → "what s new") → route straight to the brain so
 *  the user isn't left talking to a silent recorder. */
export function wakeRemainder(text: string): string | null {
  const t = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return null;
  for (const form of WAKE_FORMS) {
    if (t === form) return "";
    if (t.startsWith(form + " ")) {
      const rest = t.slice(form.length).trim();
      const trailing = rest.split(" ").filter(Boolean).length;
      if (trailing <= MAX_TRAILING_WORDS) return rest;
    }
  }
  return null;
}

export function matchWake(text: string): boolean {
  return wakeRemainder(text) !== null;
}
