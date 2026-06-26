export interface ToolCtx {
  baseUrl: string;
  token: string;
  fetchFn: typeof fetch;
}
// The MCP input schema is declared inline in server.ts (raw Zod shape); these
// defs carry only name + description for registration.
export const TOOL_DEFS = [
  {
    name: "meetings_today",
    description: "List the user's meetings scheduled for today (title + time).",
  },
  {
    name: "meetings_upcoming",
    description: "List upcoming meetings within the next N hours.",
  },
  {
    name: "meeting_prep_latest",
    description:
      "The most recent prepared meeting brief (title, time, file path).",
  },
  {
    name: "pending_items",
    description:
      "Counts of pending permission prompts and unread notifications.",
  },
] as const;

async function get(ctx: ToolCtx, path: string): Promise<any> {
  const res = await ctx.fetchFn(`${ctx.baseUrl}${path}`, {
    headers: { "x-foxy-voice-token": ctx.token },
  });
  if (!res.ok) throw new Error(`foxy data ${path} → ${res.status}`);
  return res.json();
}
export async function callTool(
  name: string,
  args: any,
  ctx: ToolCtx,
): Promise<string> {
  switch (name) {
    case "meetings_today": {
      const { meetings } = await get(ctx, "/agent/voice/meetings-today");
      return JSON.stringify(meetings);
    }
    case "meetings_upcoming": {
      const h = Number(args?.hours) || 24;
      const { meetings } = await get(
        ctx,
        `/agent/voice/meetings-upcoming?hours=${h}`,
      );
      return JSON.stringify(meetings);
    }
    case "meeting_prep_latest":
      return JSON.stringify(await get(ctx, "/agent/voice/prep-latest"));
    case "pending_items":
      return JSON.stringify(await get(ctx, "/agent/voice/pending"));
    default:
      throw new Error(`unknown tool ${name}`);
  }
}
