// Foxy Agent — calendar connector public API.
export { GraphCalendarClient } from "./graph-client";
export type {
  GraphCalendarClientOptions,
  GraphFetch,
  GraphResponse,
} from "./graph-client";
export { parseGraphEvent, toEpochMs, canonicalEmail } from "./parse";
export { CalendarIngestor } from "./ingest";
export type { IngestResult } from "./ingest";
export { syncCalendar } from "./sync";
export type {
  RawGraphEvent,
  RawGraphAttendee,
  ParsedMeeting,
  ParsedAttendee,
} from "./types";
