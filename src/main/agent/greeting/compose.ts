// First-interaction-of-the-day spoken brief, composed from LOCAL data only
// (synced calendar in sqlite) — instant, no LLM call. Pure. The owner's name
// is fixed here until Phase 4 (memory/persona) owns it.

export interface GreetingMeeting {
  title: string | null;
  startAt: number | null;
}

const NAME = "Arul";

function dayPart(now: Date): string {
  const h = now.getHours();
  if (h < 12) return "Morning";
  if (h < 17) return "Afternoon";
  return "Evening";
}

function speakTime(ts: number): string {
  const d = new Date(ts);
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return m === 0
    ? `${h} ${ampm}`
    : `${h}:${String(m).padStart(2, "0")} ${ampm}`;
}

export function composeGreeting(
  now: Date,
  meetings: GreetingMeeting[],
  firstOfDay: boolean,
): string {
  if (!firstOfDay) return "Welcome back.";
  const prefix = `${dayPart(now)} ${NAME}`;
  const offer = " Say hey Foxy, what's new, for the full rundown.";
  const timed = meetings.filter((m) => typeof m.startAt === "number");
  if (timed.length === 0) {
    return `${prefix} — no meetings today, clear runway.${offer}`;
  }
  const n = timed.length;
  const noun = n === 1 ? "meeting" : "meetings";
  const upcoming = timed
    .filter((m) => (m.startAt as number) >= now.getTime())
    .sort((a, b) => (a.startAt as number) - (b.startAt as number))[0];
  if (!upcoming) {
    return `${prefix} — you had ${n} ${noun} today, all done.${offer}`;
  }
  const label = now.getTime() < (timed[0].startAt as number) ? "first" : "next";
  return `${prefix} — you have ${n} ${noun} today, ${label} at ${speakTime(
    upcoming.startAt as number,
  )}.${offer}`;
}
