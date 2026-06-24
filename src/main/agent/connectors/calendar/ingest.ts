// Foxy Agent — calendar ingestion into the local datastore.
//
// Upserts ParsedMeeting rows idempotently: a meeting is identified by its
// external_links row (connector=msgraph, external_system=graph-event,
// external_id=event id), so re-ingesting the same events updates rather than
// duplicates. Attendees are normalized into contacts + a meeting_attendees
// junction (replaced wholesale per meeting on each ingest).

import type Database from "better-sqlite3";
import { ParsedMeeting } from "./types";

const CONNECTOR = "msgraph";
const EXTERNAL_SYSTEM = "graph-event";

export interface IngestResult {
  created: number;
  updated: number;
  meetingsTotal: number;
}

export class CalendarIngestor {
  constructor(private readonly db: Database.Database) {}

  /** Idempotently upsert a batch of parsed meetings. Runs in one transaction. */
  ingest(meetings: ParsedMeeting[]): IngestResult {
    const db = this.db;

    const upsertContact = db.prepare(
      `INSERT INTO contacts (email, display_name, created_at, updated_at)
       VALUES (@email, @name, @now, @now)
       ON CONFLICT(email) DO UPDATE SET
         display_name = COALESCE(excluded.display_name, contacts.display_name),
         updated_at   = excluded.updated_at
       RETURNING id`,
    );
    const findLink = db.prepare(
      `SELECT entity_id FROM external_links
       WHERE connector=? AND external_system=? AND external_id=?`,
    );
    const insertMeeting = db.prepare(
      `INSERT INTO meetings
         (title, start_at, end_at, organizer_contact_id, original_timezone,
          online_join_url, agenda, status, created_at, updated_at)
       VALUES
         (@title, @startAt, @endAt, @organizerId, @originalTz,
          @joinUrl, @agenda, @status, @now, @now)
       RETURNING id`,
    );
    const updateMeeting = db.prepare(
      `UPDATE meetings SET
         title=@title, start_at=@startAt, end_at=@endAt,
         organizer_contact_id=@organizerId, original_timezone=@originalTz,
         online_join_url=@joinUrl, agenda=@agenda, status=@status, updated_at=@now
       WHERE id=@id`,
    );
    // NOTE: better-sqlite3 forbids mixing positional (?) and named (@x)
    // params in one statement — these use named params throughout.
    const insertLink = db.prepare(
      `INSERT INTO external_links
         (entity_type, entity_id, connector, external_system, external_id,
          external_url, external_etag, last_synced_at, created_at)
       VALUES ('meeting', @entityId, @connector, @externalSystem, @externalId,
               @url, @etag, @now, @now)`,
    );
    const touchLink = db.prepare(
      `UPDATE external_links SET external_url=@url, external_etag=@etag, last_synced_at=@now
       WHERE connector=@connector AND external_system=@externalSystem AND external_id=@externalId`,
    );
    const clearAttendees = db.prepare(
      `DELETE FROM meeting_attendees WHERE meeting_id=?`,
    );
    const insertAttendee = db.prepare(
      `INSERT INTO meeting_attendees (meeting_id, contact_id, role, response_status)
       VALUES (?, ?, ?, ?)`,
    );

    const contactId = (
      email: string,
      name: string | null,
      now: number,
    ): number => (upsertContact.get({ email, name, now }) as { id: number }).id;

    const result: IngestResult = { created: 0, updated: 0, meetingsTotal: 0 };

    const run = db.transaction((batch: ParsedMeeting[]) => {
      for (const m of batch) {
        const now = Date.now();
        const organizerId = m.organizer
          ? contactId(m.organizer.email, m.organizer.name, now)
          : null;

        const fields = {
          title: m.title,
          startAt: m.startAt,
          endAt: m.endAt,
          organizerId,
          originalTz: m.originalTimezone,
          joinUrl: m.joinUrl,
          agenda: m.agenda,
          status: m.status,
          now,
        };

        const existing = findLink.get(
          CONNECTOR,
          EXTERNAL_SYSTEM,
          m.externalId,
        ) as { entity_id: number } | undefined;

        let meetingId: number;
        if (existing) {
          meetingId = existing.entity_id;
          updateMeeting.run({ ...fields, id: meetingId });
          touchLink.run({
            connector: CONNECTOR,
            externalSystem: EXTERNAL_SYSTEM,
            url: m.webLink,
            etag: m.etag,
            now,
            externalId: m.externalId,
          });
          result.updated++;
        } else {
          meetingId = (insertMeeting.get(fields) as { id: number }).id;
          insertLink.run({
            connector: CONNECTOR,
            externalSystem: EXTERNAL_SYSTEM,
            entityId: meetingId,
            externalId: m.externalId,
            url: m.webLink,
            etag: m.etag,
            now,
          });
          result.created++;
        }

        // Replace attendee set for this meeting.
        clearAttendees.run(meetingId);
        for (const a of m.attendees) {
          const cid = contactId(a.email, a.name, now);
          insertAttendee.run(meetingId, cid, a.role, a.responseStatus);
        }
      }
    });

    run(meetings);
    result.meetingsTotal = (
      db.prepare("SELECT COUNT(*) AS c FROM meetings").get() as { c: number }
    ).c;
    return result;
  }
}
