// Foxy Agent — meeting prep generation.
//
// Composes the datastore (meetings + attendees) and the LLM layer into a prep
// brief with a `speakable` one-liner (voice-ready). The selection + prompt
// logic is pure; generate() goes through the injected LlmService — so the core
// is fully unit-testable. Live MCP attendee-enrichment (open Jira/ADO tickets,
// Slack threads) is a later layer; this first cut briefs from calendar context.

import { LlmService } from "../llm";

export interface PrepMeeting {
  id: number;
  title: string | null;
  startAt: number | null;
  endAt: number | null;
  agenda: string | null;
  status: string;
}

export interface PrepAttendee {
  name: string | null;
  email: string;
  role: string | null;
  responseStatus: string | null;
}

export interface PrepBrief {
  meetingId: number;
  /** One-line spoken summary (TTS). */
  speakable: string;
  /** Markdown brief (visual). */
  brief: string;
  /** Short pre-meeting checklist. */
  checklist: string[];
  raw?: string;
}

/** JSON schema for the LLM prep output. */
export const PREP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["speakable", "brief"],
  properties: {
    speakable: {
      type: "string",
      description:
        "One spoken sentence: what's next, who's in it, the one thing to be ready for.",
    },
    brief: {
      type: "string",
      description:
        "Concise markdown brief: purpose, attendees, key points to raise.",
    },
    checklist: {
      type: "array",
      items: { type: "string" },
      description: "Up to 5 short pre-meeting checklist items.",
    },
  },
} as const;

const PREP_SYSTEM =
  "You are Foxy, a concise executive meeting-prep assistant. Be brief and " +
  "concrete. The `speakable` field must read naturally aloud in one sentence.";

/** Minutes-to-start, human phrasing for the prompt. */
function minutesToStart(meeting: PrepMeeting, nowMs: number): string {
  if (meeting.startAt == null) return "soon";
  const mins = Math.round((meeting.startAt - nowMs) / 60000);
  if (mins <= 0) return "now";
  return `in ${mins} minute${mins === 1 ? "" : "s"}`;
}

/** Build the LLM prompt from calendar context. Pure. */
export function buildPrepPrompt(
  meeting: PrepMeeting,
  attendees: PrepAttendee[],
  nowMs: number,
): string {
  const who =
    attendees.length > 0
      ? attendees
          .map(
            (a) =>
              `- ${a.name ?? a.email}${a.role ? ` (${a.role})` : ""}${a.responseStatus ? ` [${a.responseStatus}]` : ""}`,
          )
          .join("\n")
      : "- (no attendee list)";
  return [
    `Meeting "${meeting.title ?? "(untitled)"}" starts ${minutesToStart(meeting, nowMs)}.`,
    meeting.agenda ? `\nAgenda / notes:\n${meeting.agenda}` : "",
    `\nAttendees:\n${who}`,
    `\nProduce a short prep brief, a one-sentence spoken summary, and up to 5 checklist items to be ready.`,
  ].join("\n");
}

/**
 * Meetings that should be prepped right now: starting within the lead window,
 * not already started, not cancelled, and not already prepped. Pure.
 */
export function selectDueForPrep(
  meetings: PrepMeeting[],
  nowMs: number,
  leadMs: number,
  preppedIds: ReadonlySet<number>,
): PrepMeeting[] {
  return meetings.filter(
    (m) =>
      m.status !== "cancelled" &&
      m.startAt != null &&
      m.startAt > nowMs &&
      m.startAt <= nowMs + leadMs &&
      !preppedIds.has(m.id),
  );
}

export class MeetingPrepService {
  constructor(private readonly llm: LlmService) {}

  async generate(
    meeting: PrepMeeting,
    attendees: PrepAttendee[],
    nowMs: number,
  ): Promise<PrepBrief> {
    const { structured, raw } = await this.llm.runStructured({
      prompt: buildPrepPrompt(meeting, attendees, nowMs),
      schema: PREP_SCHEMA,
      system: PREP_SYSTEM,
      requiredKeys: ["speakable", "brief"],
    });
    const s = structured as {
      speakable?: unknown;
      brief?: unknown;
      checklist?: unknown;
    };
    return {
      meetingId: meeting.id,
      speakable: String(s.speakable ?? ""),
      brief: String(s.brief ?? ""),
      checklist: Array.isArray(s.checklist) ? s.checklist.map(String) : [],
      raw,
    };
  }
}
