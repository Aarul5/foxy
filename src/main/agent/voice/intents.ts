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

/** Barge-in / abort — only when the WHOLE utterance is a stop command, so a
 *  normal query that merely contains "stop"/"cancel" isn't cancelled. */
export function matchStop(text: string): boolean {
  const t = norm(text).trim();
  const EXACT = [
    "stop",
    "cancel",
    "nevermind",
    "never mind",
    "stop it",
    "cancel that",
    "shut up",
    "be quiet",
  ];
  if (EXACT.includes(t)) return true;
  // also a ≤2-word utterance that starts with stop/cancel (e.g. "stop now")
  const words = t.split(" ").filter(Boolean);
  return words.length <= 2 && (words[0] === "stop" || words[0] === "cancel");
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

/** Yes/no for a spoken write-confirmation. Stop/cancel words count as "no". */
export function matchYesNo(text: string): "yes" | "no" | null {
  if (matchStop(text)) return "no";
  const t = norm(text);
  if (has(t, NEGATE)) return "no";
  if (has(t, AFFIRM)) return "yes";
  return null;
}

export type VoiceModel = "haiku" | "sonnet";

// Synthesis / multi-source processing signals → the heavier model. Tune freely:
// add words that should make Foxy "think harder". Everything not matched here
// defaults to the fast model, so add words to ESCALATE, not to speed up.
const COMPLEX_SIGNALS = [
  "prep",
  "prepare",
  "preparation",
  "brief",
  "briefing",
  "cross check",
  "compare",
  "comparison",
  "analyse",
  "analyze",
  "analysis",
  "summarise",
  "summarize",
  "summary",
  "draft",
  "report",
  "correlate",
  "combine",
  "reconcile",
  "across",
  "plan",
  "strategy",
  "breakdown",
  "deep dive",
  "investigate",
  "write",
];

/** Pick the model tier for a conversational turn. Cheap lookups (meetings,
 *  messages, status) default to "haiku" (fast); synthesis, data processing and
 *  cross-checking across sources → "sonnet" (capable). Pure, zero latency. */
export function pickVoiceModel(text: string): VoiceModel {
  return has(norm(text), COMPLEX_SIGNALS) ? "sonnet" : "haiku";
}
