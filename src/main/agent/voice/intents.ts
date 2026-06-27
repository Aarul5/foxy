// Pure utterance → intent matchers. Keyword-based (case-insensitive), tuned
// for short spoken commands. No I/O.
export interface Option {
  id: string;
  label: string;
}

const norm = (t: string) =>
  ` ${t
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()} `;
const has = (t: string, words: string[]) =>
  words.some((w) => t.includes(` ${w} `));

/** Barge-in / abort. */
export function matchStop(text: string): boolean {
  const t = norm(text);
  return has(t, ["stop", "cancel", "nevermind"]) || t.includes(" never mind ");
}

/** Map an utterance to a permission-bubble verb, or null. */
export function matchPermissionVerb(
  text: string,
): "approve" | "deny" | "defer" | null {
  const t = norm(text);
  if (has(t, ["deny", "reject", "no", "nope", "don't", "dont"])) return "deny";
  if (has(t, ["defer", "later", "skip", "snooze"])) return "defer";
  if (
    has(t, [
      "approve",
      "allow",
      "yes",
      "yeah",
      "yep",
      "ok",
      "okay",
      "sure",
      "go",
    ])
  )
    return "approve";
  return null;
}

const AFFIRM = [
  "yes",
  "yeah",
  "yep",
  "ok",
  "okay",
  "sure",
  "do",
  "go",
  "confirm",
];
const NEGATE = ["no", "nope", "cancel", "close", "dismiss", "don't", "dont"];

/** Map an utterance to one of an active request's option ids, or null. */
export function matchOption(text: string, options: Option[]): string | null {
  const t = norm(text);
  // 1) direct label / id word match
  for (const o of options) {
    if (
      t.includes(` ${o.label.toLowerCase()} `) ||
      t.includes(` ${o.id.toLowerCase()} `)
    )
      return o.id;
  }
  // 2) affirmative → a yes/approve/ok-ish option; negative → no/close/cancel-ish
  const find = (ids: string[]) =>
    options.find(
      (o) =>
        ids.includes(o.id.toLowerCase()) ||
        ids.some((w) => o.label.toLowerCase() === w),
    )?.id ?? null;
  if (has(t, AFFIRM))
    return (
      find(["yes", "approve", "ok", "confirm", "open"]) ??
      options[0]?.id ??
      null
    );
  if (has(t, NEGATE))
    return find(["no", "close", "cancel", "deny", "dismiss"]) ?? null;
  return null;
}
