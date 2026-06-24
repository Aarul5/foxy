// Foxy Agent — MS Graph calendar read client.
//
// Decoupled from auth (a getAccessToken provider is injected) and from the
// network (fetchFn is injectable), so request construction, pagination, and
// response handling are testable with fixtures. Production uses global fetch
// and a token provider backed by the token store.

import { RawGraphEvent } from "./types";

export interface GraphResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}
export type GraphFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<GraphResponse>;

export interface GraphCalendarClientOptions {
  /** Returns a valid access token (refreshing upstream as needed). */
  getAccessToken: () => Promise<string>;
  /** Injectable fetch; defaults to global fetch. */
  fetchFn?: GraphFetch;
  /** Graph base URL; defaults to v1.0. */
  baseUrl?: string;
  /** Output timezone for start/end (Prefer header); defaults to UTC. */
  timezone?: string;
  /** Mailbox path; defaults to "/me". */
  userPath?: string;
}

const EVENT_SELECT = [
  "id",
  "subject",
  "bodyPreview",
  "start",
  "end",
  "originalStartTimeZone",
  "isOnlineMeeting",
  "onlineMeeting",
  "webLink",
  "organizer",
  "attendees",
  "isCancelled",
].join(",");

export class GraphCalendarClient {
  private readonly getAccessToken: () => Promise<string>;
  private readonly fetchFn: GraphFetch;
  private readonly baseUrl: string;
  private readonly timezone: string;
  private readonly userPath: string;

  constructor(opts: GraphCalendarClientOptions) {
    this.getAccessToken = opts.getAccessToken;
    this.fetchFn = opts.fetchFn ?? (globalThis.fetch as unknown as GraphFetch);
    this.baseUrl = opts.baseUrl ?? "https://graph.microsoft.com/v1.0";
    this.timezone = opts.timezone ?? "UTC";
    this.userPath = opts.userPath ?? "/me";
  }

  /**
   * Fetch all events overlapping [startIso, endIso], following @odata.nextLink
   * pagination. calendarView expands recurring series into instances.
   */
  async getCalendarView(
    startIso: string,
    endIso: string,
  ): Promise<RawGraphEvent[]> {
    const token = await this.getAccessToken();
    const headers = {
      Authorization: `Bearer ${token}`,
      // Multiple preferences are comma-separated. UTC output keeps time parsing
      // offset-free; text bodies avoid HTML in the agenda.
      Prefer: `outlook.timezone="${this.timezone}", outlook.body-content-type="text"`,
    };

    let url =
      `${this.baseUrl}${this.userPath}/calendarView` +
      `?startDateTime=${encodeURIComponent(startIso)}` +
      `&endDateTime=${encodeURIComponent(endIso)}` +
      `&$select=${EVENT_SELECT}` +
      `&$orderby=${encodeURIComponent("start/dateTime")}` +
      `&$top=100`;

    const events: RawGraphEvent[] = [];
    // Guard against a pathological nextLink loop.
    for (let page = 0; url && page < 50; page++) {
      const res = await this.fetchFn(url, { method: "GET", headers });
      if (!res.ok) {
        throw new Error(
          `[GraphCalendarClient] calendarView ${res.status}: ${await res.text()}`,
        );
      }
      const body = (await res.json()) as {
        value?: RawGraphEvent[];
        "@odata.nextLink"?: string;
      };
      if (Array.isArray(body.value)) events.push(...body.value);
      url = body["@odata.nextLink"] ?? "";
    }
    return events;
  }
}
