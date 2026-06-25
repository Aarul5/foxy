// Foxy Agent — pure Graph-event → ParsedMeeting normalizer.
//
// No I/O, no DB — deterministic and unit-testable. Times are normalized to
// epoch ms. The Graph client requests times in UTC (Prefer: outlook.timezone),
// so a dateTime without an explicit offset is treated as UTC.

import { RawGraphEvent, ParsedMeeting, ParsedAttendee } from "./types";

/** Lowercase + trim an email; null/empty -> null. */
export function canonicalEmail(addr?: string | null): string | null {
  if (!addr) return null;
  const e = addr.trim().toLowerCase();
  return e.length ? e : null;
}

/**
 * Parse a Graph dateTime to epoch ms. If the string carries no timezone
 * offset (the shape Graph returns when we request a specific Prefer timezone),
 * it is interpreted as UTC.
 */
export function toEpochMs(dateTime?: string): number | null {
  if (!dateTime) return null;
  const hasOffset = /([Zz]|[+-]\d\d:?\d\d)$/.test(dateTime.trim());
  const iso = hasOffset ? dateTime.trim() : dateTime.trim() + "Z";
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function parseGraphEvent(raw: RawGraphEvent): ParsedMeeting {
  const organizerEmail = canonicalEmail(raw.organizer?.emailAddress?.address);
  const organizer = organizerEmail
    ? { email: organizerEmail, name: raw.organizer?.emailAddress?.name ?? null }
    : null;

  const attendees: ParsedAttendee[] = [];
  const seen = new Set<string>();
  for (const a of raw.attendees ?? []) {
    const email = canonicalEmail(a.emailAddress?.address);
    if (!email || seen.has(email)) continue; // drop blanks + de-dupe within event
    seen.add(email);
    attendees.push({
      email,
      name: a.emailAddress?.name ?? null,
      role: a.type ?? null,
      responseStatus: a.status?.response ?? null,
    });
  }

  const agenda =
    raw.bodyPreview?.trim() ||
    (raw.body?.content ? raw.body.content.trim() : "") ||
    null;

  // An organiser's cancellation often arrives on the attendee's copy with the
  // subject prefixed "Canceled:"/"Cancelled:" while isCancelled stays false —
  // treat that as cancelled too, so prep can filter on status alone.
  const titleCancelled = /^\s*cancell?ed:\s/i.test(raw.subject ?? "");

  return {
    externalId: raw.id,
    etag: raw["@odata.etag"] ?? null,
    title: raw.subject ?? null,
    agenda,
    startAt: toEpochMs(raw.start?.dateTime),
    endAt: toEpochMs(raw.end?.dateTime),
    originalTimezone: raw.originalStartTimeZone ?? raw.start?.timeZone ?? null,
    joinUrl: raw.isOnlineMeeting ? (raw.onlineMeeting?.joinUrl ?? null) : null,
    webLink: raw.webLink ?? null,
    status: raw.isCancelled || titleCancelled ? "cancelled" : "scheduled",
    organizer,
    attendees,
  };
}
