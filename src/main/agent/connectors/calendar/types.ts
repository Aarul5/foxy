// Foxy Agent — MS Graph calendar types.
//
// RawGraphEvent is the subset of a Graph calendarView event we consume.
// ParsedMeeting is our normalized, storage-ready shape (epoch-ms times,
// canonical emails) produced by parse.ts and consumed by ingest.ts.

export interface GraphEmailAddress {
  name?: string;
  address?: string;
}

export interface RawGraphAttendee {
  type?: string; // required | optional | resource
  status?: { response?: string; time?: string };
  emailAddress?: GraphEmailAddress;
}

export interface RawGraphEvent {
  id: string;
  subject?: string;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  originalStartTimeZone?: string;
  isOnlineMeeting?: boolean;
  onlineMeeting?: { joinUrl?: string };
  webLink?: string;
  organizer?: { emailAddress?: GraphEmailAddress };
  attendees?: RawGraphAttendee[];
  isCancelled?: boolean;
  "@odata.etag"?: string;
}

export interface ParsedAttendee {
  email: string;
  name: string | null;
  role: string | null; // required | optional | resource
  responseStatus: string | null;
}

export interface ParsedMeeting {
  externalId: string;
  etag: string | null;
  title: string | null;
  agenda: string | null;
  startAt: number | null; // epoch ms (UTC)
  endAt: number | null; // epoch ms (UTC)
  originalTimezone: string | null;
  joinUrl: string | null;
  webLink: string | null;
  status: string; // scheduled | cancelled
  organizer: { email: string; name: string | null } | null;
  attendees: ParsedAttendee[];
}
