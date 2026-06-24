// Foxy Agent — calendar sync orchestration: fetch -> parse -> ingest.

import { GraphCalendarClient } from "./graph-client";
import { CalendarIngestor, IngestResult } from "./ingest";
import { parseGraphEvent } from "./parse";

/**
 * Pull the calendar window from Graph, normalize, and idempotently upsert into
 * the local datastore. Returns the ingest counts.
 */
export async function syncCalendar(
  client: GraphCalendarClient,
  ingestor: CalendarIngestor,
  startIso: string,
  endIso: string,
): Promise<IngestResult> {
  const raw = await client.getCalendarView(startIso, endIso);
  const parsed = raw.map(parseGraphEvent);
  return ingestor.ingest(parsed);
}
