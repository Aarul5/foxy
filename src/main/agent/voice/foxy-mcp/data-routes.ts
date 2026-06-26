// Pure mapper: path + query + data providers → {status, json}. No I/O, no http.
export interface VoiceDataProviders {
  meetingsToday: () => Array<{
    id: number;
    title: string | null;
    startAt: number | null;
  }>;
  meetingsUpcoming: (
    hours: number,
  ) => Array<{ id: number; title: string | null; startAt: number | null }>;
  latestPrep: () => {
    meetingId: number;
    title: string | null;
    meetingAt: number | null;
    filePath: string;
  } | null;
  pending: () => { permissions: number; notifications: number };
}
export interface VoiceDataResult {
  status: number;
  json: any;
}

export function resolveVoiceData(
  path: string,
  query: Record<string, string>,
  p: VoiceDataProviders,
): VoiceDataResult {
  switch (path) {
    case "/agent/voice/meetings-today":
      return { status: 200, json: { meetings: p.meetingsToday() } };
    case "/agent/voice/meetings-upcoming": {
      const hours = Math.max(1, Math.min(168, Number(query.hours) || 24));
      return {
        status: 200,
        json: { hours, meetings: p.meetingsUpcoming(hours) },
      };
    }
    case "/agent/voice/prep-latest":
      return { status: 200, json: p.latestPrep() ?? { empty: true } };
    case "/agent/voice/pending":
      return { status: 200, json: p.pending() };
    default:
      return { status: 404, json: { error: "unknown voice data route" } };
  }
}
