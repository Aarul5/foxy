# Voice Agent — Plan 1: Foxy local-data access (HTTP endpoints + stdio MCP proxy)

> **For agentic workers:** REQUIRED SUB-SKILL: use `drdr-engineering:subagent-driven-development` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Give `claude -p` read-only access to Foxy's own data (today's/upcoming meetings, latest prep, pending items) via a stdio MCP server that proxies to new read-only endpoints on Foxy's existing localhost HTTP server.
**Architecture:** Foxy (Electron, the single DB owner) serves token-guarded read-only `GET /agent/voice/*` JSON on its existing hook HTTP server (127.0.0.1). A tiny standalone stdio MCP server — spawned by `claude -p` via `--mcp-config` — exposes MCP tools that simply `fetch` those endpoints. No cross-process `better-sqlite3` (the MCP server touches no native module); reuses the existing port.
**Tech Stack:** Node `http` (existing server), `@modelcontextprotocol/sdk@1.29.0` (NEW), esbuild (existing), TypeScript/ESM.
**Status:** Tasks 1–8 complete + integration chain (server.cjs ↔ HTTP ↔ token) verified. Task 9 live `claude -p` e2e (needs Foxy running + claude CLI) pending user.

Part of the voice series: Plan 1 (this) → Plan 2 (voice core/main) → Plan 3 (renderer audio). Spec: [../2026-06-26-voice-agent-design.md](../2026-06-26-voice-agent-design.md).

---

## File structure

| File                                           | Create/Modify | Responsibility                                                                       |
| ---------------------------------------------- | ------------- | ------------------------------------------------------------------------------------ |
| `package.json`                                 | Modify        | add `@modelcontextprotocol/sdk@1.29.0`; add `build:voice-mcp` script                 |
| `src/main/agent/connector-service.ts`          | Modify        | read-only queries: `getMeetingsToday`, `getLatestPrep` (reuse `getUpcomingMeetings`) |
| `src/main/agent/voice/foxy-mcp/data-routes.ts` | Create        | pure: map (path, query, providers) → `{status, json}` for `/agent/voice/*`           |
| `src/main/http-server.ts`                      | Modify        | `setVoiceDataHandler(fn)` + route `GET /agent/voice/*` with token check              |
| `src/main/main.ts`                             | Modify        | generate per-launch voice token; wire `setVoiceDataHandler` to real stores           |
| `src/main/agent/voice/foxy-mcp/config.ts`      | Create        | pure: `buildVoiceMcpConfig(port, token, serverJsPath)` → `--mcp-config` JSON         |
| `src/main/agent/voice/foxy-mcp/tools.ts`       | Create        | pure: tool defs + `callTool(name,args,{baseUrl,token,fetchFn})` → text               |
| `src/main/agent/voice/foxy-mcp/server.ts`      | Create        | stdio MCP entry: registers tools, wires `tools.ts` to real `fetch`                   |
| `esbuild.voice-mcp.mjs`                        | Create        | bundles `server.ts` → `dist/voice-mcp/server.cjs` (node-runnable)                    |

Verify harnesses live at repo root as `verify-*.cjs` (existing convention; deleted after use unless noted).

---

## Task 1 — Add the MCP SDK dependency + build entry

**Files:** Modify `package.json`; Create `esbuild.voice-mcp.mjs`.

- [ ] Confirm the current published version (don't trust memory):
  ```bash
  npm view @modelcontextprotocol/sdk version
  ```
  Expected: `1.29.0` (or newer — pin whatever this prints).
- [ ] Install pinned:
  ```bash
  npm install @modelcontextprotocol/sdk@1.29.0
  ```
- [ ] Create `esbuild.voice-mcp.mjs` (bundles the stdio server to a single node-runnable CJS file — it must run under plain `node`, NOT Electron):
  ```js
  import { build } from "esbuild";
  await build({
    entryPoints: ["src/main/agent/voice/foxy-mcp/server.ts"],
    bundle: true,
    platform: "node",
    target: "node18",
    format: "cjs",
    outfile: "dist/voice-mcp/server.cjs",
    // The SDK + our code only; no native modules are imported here.
  });
  console.log("✓ built voice-mcp");
  ```
- [ ] Add the script to `package.json` `scripts` and chain it into `build`:
  ```json
  "build:voice-mcp": "node esbuild.voice-mcp.mjs",
  ```
  Append ` && npm run build:voice-mcp` to the existing `"build"` script.
- [ ] (Tasks 6–7 create `server.ts`; this build step is verified there.) For now just confirm install:
  ```bash
  node -e "console.log(require('@modelcontextprotocol/sdk/package.json').version)"
  ```
  Expected: prints the pinned version.
- [ ] Commit: `chore(voice): add @modelcontextprotocol/sdk + voice-mcp build entry`.

---

## Task 2 — Read-only DB queries on connector-service

`getUpcomingMeetings(withinMs)` already exists and returns
`{id,title,startAt,endAt,agenda,status}[]`. Add today + latest-prep.

**Files:** Modify `src/main/agent/connector-service.ts`; Test `verify-voice-queries.cjs` (python sqlite3, ABI-independent).

- [ ] RED — write `verify-voice-queries.cjs` asserting the SQL (seed a temp DB with the v3 schema, two meetings today + one tomorrow, one prepped + one skipped row):
  ```js
  // verify-voice-queries.cjs — validates the SQL used by the new methods
  const { execFileSync } = require("child_process");
  const sql = `
  CREATE TABLE meetings(id INTEGER PRIMARY KEY, title TEXT, start_at INTEGER, end_at INTEGER, agenda TEXT, status TEXT NOT NULL DEFAULT 'scheduled');
  CREATE TABLE meeting_preps(id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id INTEGER, title TEXT, meeting_at INTEGER, file_path TEXT NOT NULL, confidence TEXT, status TEXT NOT NULL DEFAULT 'prepped', created_at INTEGER NOT NULL);
  INSERT INTO meetings VALUES (1,'A',{T0},{T0e},NULL,'scheduled'),(2,'B',{T1},{T1e},NULL,'scheduled'),(3,'Tomorrow',{TMR},{TMRe},NULL,'scheduled');
  INSERT INTO meeting_preps(meeting_id,title,meeting_at,file_path,confidence,status,created_at) VALUES (1,'A',{T0},'/x/a.md','high','prepped',10),(2,'B',{T1},'','','skipped',11);
  -- meetings today: start_at within [todayStart, todayEnd)
  SELECT id,title FROM meetings WHERE start_at >= {todayStart} AND start_at < {todayEnd} ORDER BY start_at;
  -- latest PREPPED prep:
  SELECT meeting_id,title,meeting_at,file_path FROM meeting_preps WHERE status='prepped' ORDER BY created_at DESC LIMIT 1;
  `;
  // substitute concrete epoch values for today/tomorrow, run via: python -c "import sqlite3 ..."
  ```
  (Use the python-sqlite3 harness pattern already used in this repo; assert "today" returns ids [1,2] not 3, and latest prep is meeting 1.)
- [ ] Run it — it fails (methods don't exist yet, or SQL unproven). Confirm the SQL returns the expected rows once you paste it into the python harness.
- [ ] GREEN — add to `AgentConnectorService` (after `getUpcomingMeetings`):

  ```ts
  /** Meetings whose start is within today (local midnight → next midnight). */
  getMeetingsToday(): Array<{ id: number; title: string | null; startAt: number | null }> {
    if (!this.ensureInit() || !this.db) return [];
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const end = start.getTime() + 86_400_000;
    return this.db
      .prepare(
        `SELECT id, title, start_at AS startAt FROM meetings
         WHERE start_at >= ? AND start_at < ? ORDER BY start_at`,
      )
      .all(start.getTime(), end) as Array<{ id: number; title: string | null; startAt: number | null }>;
  }

  /** The most recent successfully-prepped meeting (status='prepped'), or null. */
  getLatestPrep(): { meetingId: number; title: string | null; meetingAt: number | null; filePath: string } | null {
    if (!this.ensureInit() || !this.db) return null;
    const row = this.db
      .prepare(
        `SELECT meeting_id AS meetingId, title, meeting_at AS meetingAt, file_path AS filePath
         FROM meeting_preps WHERE status='prepped' ORDER BY created_at DESC LIMIT 1`,
      )
      .get() as { meetingId: number; title: string | null; meetingAt: number | null; filePath: string } | undefined;
    return row ?? null;
  }
  ```

- [ ] Re-run the python harness with the exact SQL from the methods — passes. Then `rm verify-voice-queries.cjs`.
- [ ] `npm run build:main` → exit 0. Commit: `feat(voice): read-only meetings-today + latest-prep queries`.

---

## Task 3 — Pure route mapper for `/agent/voice/*`

Keep the HTTP server generic: it delegates `/agent/voice/*` to an injected
provider. This task builds the PURE mapper (no `http`), fully unit-testable.

**Files:** Create `src/main/agent/voice/foxy-mcp/data-routes.ts`; Test `verify-voice-routes.cjs`.

- [ ] RED — `verify-voice-routes.cjs` (Node, against `dist`): assert routing + shapes:
  ```js
  const {
    resolveVoiceData,
  } = require("./dist/main/main/agent/voice/foxy-mcp/data-routes.js");
  const providers = {
    meetingsToday: () => [{ id: 1, title: "Standup", startAt: 1 }],
    meetingsUpcoming: (h) => [{ id: 2, title: "Sync", startAt: 2 }],
    latestPrep: () => ({
      meetingId: 1,
      title: "Standup",
      meetingAt: 1,
      filePath: "/x/a.md",
    }),
    pending: () => ({ permissions: 1, notifications: 2 }),
  };
  let pass = true;
  const ck = (n, c) => {
    console.log((c ? "PASS" : "FAIL") + " — " + n);
    if (!c) pass = false;
  };
  ck(
    "today route",
    resolveVoiceData("/agent/voice/meetings-today", {}, providers).json
      .meetings[0].title === "Standup",
  );
  ck(
    "upcoming honours hours",
    resolveVoiceData(
      "/agent/voice/meetings-upcoming",
      { hours: "6" },
      providers,
    ).json.meetings[0].id === 2,
  );
  ck(
    "prep-latest",
    resolveVoiceData("/agent/voice/prep-latest", {}, providers).json
      .filePath === "/x/a.md",
  );
  ck(
    "pending",
    resolveVoiceData("/agent/voice/pending", {}, providers).json.permissions ===
      1,
  );
  ck(
    "unknown → 404",
    resolveVoiceData("/agent/voice/nope", {}, providers).status === 404,
  );
  process.exit(pass ? 0 : 1);
  ```
- [ ] Run → fails (module missing).
- [ ] GREEN — create `data-routes.ts`:

  ```ts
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
  ```

- [ ] `npm run build:main` then run the harness → all PASS. `rm verify-voice-routes.cjs`.
- [ ] Commit: `feat(voice): pure /agent/voice route mapper`.

---

## Task 4 — HTTP server: token-guarded `/agent/voice/*` GET routing

**Files:** Modify `src/main/http-server.ts`; Test `verify-voice-http.cjs` (Node — the server is pure `http`, no Electron/native).

- [ ] RED — `verify-voice-http.cjs`: start the server, register a fake handler, assert token enforcement + JSON:
  ```js
  const { hookHttpServer } = require("./dist/main/main/http-server.js");
  (async () => {
    let pass = true;
    const ck = (n, c) => {
      console.log((c ? "PASS" : "FAIL") + " — " + n);
      if (!c) pass = false;
    };
    hookHttpServer.setVoiceDataHandler("secret-token", (path) =>
      path === "/agent/voice/meetings-today"
        ? { status: 200, json: { meetings: [] } }
        : { status: 404, json: {} },
    );
    const port = await hookHttpServer.start();
    const base = `http://127.0.0.1:${port}`;
    const noTok = await fetch(`${base}/agent/voice/meetings-today`);
    ck("401 without token", noTok.status === 401);
    const ok = await fetch(`${base}/agent/voice/meetings-today`, {
      headers: { "x-foxy-voice-token": "secret-token" },
    });
    ck(
      "200 with token",
      ok.status === 200 && (await ok.json()).meetings.length === 0,
    );
    const bad = await fetch(`${base}/agent/voice/meetings-today`, {
      headers: { "x-foxy-voice-token": "wrong" },
    });
    ck("401 with wrong token", bad.status === 401);
    hookHttpServer.stop();
    process.exit(pass ? 0 : 1);
  })();
  ```
- [ ] Run → fails (`setVoiceDataHandler` missing).
- [ ] GREEN — in `http-server.ts`:
  - Add fields to `HookHttpServer`:
    ```ts
    private voiceToken: string | null = null;
    private voiceHandler: ((path: string, query: Record<string, string>) => { status: number; json: any }) | null = null;
    setVoiceDataHandler(token: string, handler: (path: string, query: Record<string, string>) => { status: number; json: any }): void {
      this.voiceToken = token;
      this.voiceHandler = handler;
    }
    ```
  - In `handleRequest`, BEFORE the `404` fallback, add:
    ```ts
    } else if (method === "GET" && url.startsWith("/agent/voice/")) {
      this.handleVoiceData(req, res, url);
    ```
  - Add the handler:
    ```ts
    private handleVoiceData(req: http.IncomingMessage, res: http.ServerResponse, url: string): void {
      const token = req.headers["x-foxy-voice-token"];
      if (!this.voiceHandler || !this.voiceToken || token !== this.voiceToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const u = new URL(url, "http://127.0.0.1");
      const query: Record<string, string> = {};
      u.searchParams.forEach((v, k) => (query[k] = v));
      const { status, json } = this.voiceHandler(u.pathname, query);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    }
    ```
- [ ] `npm run build:main`, run harness → all PASS. `rm verify-voice-http.cjs`.
- [ ] Commit: `feat(voice): token-guarded read-only /agent/voice HTTP routes`.

---

## Task 5 — Wire the real data handler in main.ts

**Files:** Modify `src/main/main.ts`.

- [ ] Add near the top of `app.whenReady()` setup (after stores exist), a per-launch token + wiring. Use `crypto.randomUUID()` (already available via `node:crypto`):
  ```ts
  import { randomUUID } from "crypto"; // add to imports
  // ...after hookHttpServer is started and stores exist:
  const voiceToken = randomUUID();
  (globalThis as any).__foxyVoiceToken = voiceToken; // Plan 2's brain reads this to build --mcp-config
  hookHttpServer.setVoiceDataHandler(voiceToken, (path, query) =>
    resolveVoiceData(path, query, {
      meetingsToday: () => agentConnectorService.getMeetingsToday(),
      meetingsUpcoming: (h) =>
        agentConnectorService
          .getUpcomingMeetings(h * 3_600_000)
          .map((m) => ({ id: m.id, title: m.title, startAt: m.startAt })),
      latestPrep: () => agentConnectorService.getLatestPrep(),
      pending: () => ({
        permissions: permissionManager.getQueue().length,
        notifications: notificationStore.getAll().filter((n) => !n.read).length,
      }),
    }),
  );
  ```
  (Import `resolveVoiceData` from `./agent/voice/foxy-mcp/data-routes`. Confirm `NotificationItem` has a `read` boolean via the store; adjust the unread filter to the actual field — run `grep -n "read" src/main/notification-store.ts` to confirm.)
- [ ] `npm run build:main` → exit 0.
- [ ] Manual smoke (Foxy running): with the token from logs/`__foxyVoiceToken`, the endpoint returns data:
  ```bash
  curl -s -H "x-foxy-voice-token: <token>" http://127.0.0.1:<port>/agent/voice/meetings-today
  ```
  Expected: `{"meetings":[...]}`. (Document the observed output in the commit.)
- [ ] Commit: `feat(voice): serve live read-only agent data over the hook server`.

---

## Task 6 — Pure MCP tool layer (`tools.ts`)

**Files:** Create `src/main/agent/voice/foxy-mcp/tools.ts`; Test `verify-voice-tools.cjs`.

- [ ] RED — `verify-voice-tools.cjs`: inject a fake fetch, assert each tool hits the right URL + token and returns text:
  ```js
  const {
    TOOL_DEFS,
    callTool,
  } = require("./dist/main/main/agent/voice/foxy-mcp/tools.js");
  (async () => {
    let pass = true;
    const ck = (n, c) => {
      console.log((c ? "PASS" : "FAIL") + " — " + n);
      if (!c) pass = false;
    };
    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, token: init.headers["x-foxy-voice-token"] });
      return {
        ok: true,
        json: async () => ({ meetings: [{ title: "Standup", startAt: 1 }] }),
      };
    };
    const ctx = {
      baseUrl: "http://127.0.0.1:5000",
      token: "tok",
      fetchFn: fakeFetch,
    };
    ck(
      "has tools",
      TOOL_DEFS.some((t) => t.name === "meetings_today"),
    );
    const out = await callTool("meetings_today", {}, ctx);
    ck(
      "calls correct url+token",
      calls[0].url.endsWith("/agent/voice/meetings-today") &&
        calls[0].token === "tok",
    );
    ck("returns text", typeof out === "string" && out.includes("Standup"));
    process.exit(pass ? 0 : 1);
  })();
  ```
- [ ] GREEN — create `tools.ts` (pure; `fetchFn` injected so it's testable; formats compact text for the model):

  ```ts
  export interface ToolCtx {
    baseUrl: string;
    token: string;
    fetchFn: typeof fetch;
  }
  export const TOOL_DEFS = [
    {
      name: "meetings_today",
      description:
        "List the user's meetings scheduled for today (title + time).",
      input: {},
    },
    {
      name: "meetings_upcoming",
      description: "List upcoming meetings within the next N hours.",
      input: { hours: "number (default 24)" },
    },
    {
      name: "meeting_prep_latest",
      description:
        "The most recent prepared meeting brief (title, time, file path).",
      input: {},
    },
    {
      name: "pending_items",
      description:
        "Counts of pending permission prompts and unread notifications.",
      input: {},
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
  ```

- [ ] `npm run build:main`, run harness → PASS. `rm verify-voice-tools.cjs`.
- [ ] Commit: `feat(voice): pure MCP tool layer (fetch-backed, injectable)`.

---

## Task 7 — stdio MCP server entry (`server.ts`) + build

**Files:** Create `src/main/agent/voice/foxy-mcp/server.ts`; build via `esbuild.voice-mcp.mjs` (Task 1).

- [ ] GREEN — create `server.ts` (reads env, registers `TOOL_DEFS`, delegates to `callTool` with real `fetch`):

  ```ts
  // Standalone stdio MCP server, spawned by `claude -p --mcp-config`. Runs under
  // plain node (NOT Electron); imports NO native modules — data comes over HTTP.
  import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
  import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
  import { z } from "zod";
  import { TOOL_DEFS, callTool, ToolCtx } from "./tools";

  const port = process.env.FOXY_HTTP_PORT;
  const token = process.env.FOXY_VOICE_TOKEN;
  if (!port || !token) {
    console.error("FOXY_HTTP_PORT and FOXY_VOICE_TOKEN required");
    process.exit(1);
  }
  const ctx: ToolCtx = {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    fetchFn: fetch,
  };

  const server = new McpServer({ name: "foxy", version: "1.0.0" });
  for (const def of TOOL_DEFS) {
    const shape =
      def.name === "meetings_upcoming" ? { hours: z.number().optional() } : {};
    server.registerTool(
      def.name,
      { description: def.description, inputSchema: shape },
      async (args: any) => ({
        content: [{ type: "text", text: await callTool(def.name, args, ctx) }],
      }),
    );
  }
  await server.connect(new StdioServerTransport());
  ```

  (Confirm the exact `McpServer`/`registerTool` API of the installed SDK version:
  `node -e "console.log(Object.keys(require('@modelcontextprotocol/sdk/server/mcp.js')))"` and adjust the registration call to match the installed API before finalising. `zod` ships transitively with the SDK; if not resolvable, add `zod` explicitly.)

- [ ] Build: `npm run build:voice-mcp` → `✓ built voice-mcp`, produces `dist/voice-mcp/server.cjs`.
- [ ] Smoke — the server speaks MCP over stdio (initialize handshake):
  ```bash
  FOXY_HTTP_PORT=1 FOXY_VOICE_TOKEN=x printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' | node dist/voice-mcp/server.cjs
  ```
  Expected: a JSON-RPC result line naming server `foxy` (proves it loads + handshakes under plain node). Document output in the commit.
- [ ] Commit: `feat(voice): stdio MCP server exposing Foxy local data`.

---

## Task 8 — `--mcp-config` builder (`config.ts`)

**Files:** Create `src/main/agent/voice/foxy-mcp/config.ts`; Test `verify-voice-config.cjs`.

- [ ] RED — `verify-voice-config.cjs`: assert the JSON shape claude expects (merges, not strict):
  ```js
  const {
    buildVoiceMcpConfig,
  } = require("./dist/main/main/agent/voice/foxy-mcp/config.js");
  let pass = true;
  const ck = (n, c) => {
    console.log((c ? "PASS" : "FAIL") + " — " + n);
    if (!c) pass = false;
  };
  const cfg = buildVoiceMcpConfig(
    49152,
    "tok",
    "C:/app/dist/voice-mcp/server.cjs",
  );
  const s = cfg.mcpServers.foxy;
  ck(
    "stdio command node",
    s.command === "node" && s.args[0].endsWith("server.cjs"),
  );
  ck(
    "passes port+token via env",
    s.env.FOXY_HTTP_PORT === "49152" && s.env.FOXY_VOICE_TOKEN === "tok",
  );
  process.exit(pass ? 0 : 1);
  ```
- [ ] GREEN — create `config.ts`:
  ```ts
  /** The JSON object passed to `claude -p --mcp-config` (MERGES with the user's servers). */
  export function buildVoiceMcpConfig(
    port: number,
    token: string,
    serverJsPath: string,
  ) {
    return {
      mcpServers: {
        foxy: {
          type: "stdio",
          command: "node",
          args: [serverJsPath],
          env: { FOXY_HTTP_PORT: String(port), FOXY_VOICE_TOKEN: token },
        },
      },
    };
  }
  ```
- [ ] `npm run build:main`, run harness → PASS. `rm verify-voice-config.cjs`.
- [ ] Commit: `feat(voice): --mcp-config builder for the Foxy stdio server`.

---

## Task 9 — End-to-end manual verification

**Files:** none (verification only).

- [ ] With Foxy running (so the HTTP server + data handler are live), grab the
      port + token (log them once at startup behind a debug flag, or read from the
      running process), write a temp `foxy-mcp.json` via `buildVoiceMcpConfig`, then:
  ```bash
  claude -p "Do I have any meetings today? Answer in one sentence." \
    --mcp-config ./foxy-mcp.json \
    --allowedTools "mcp__foxy__*" \
    --permission-mode dontAsk --output-format json | jq -r '.result'
  ```
  Expected: a one-sentence answer reflecting the real `meetings-today` data
  (e.g. "You have 2 meetings today: …"). This proves the full chain
  claude → MCP stdio server → Foxy HTTP → DB.
- [ ] Confirm the user's existing Slack/Notion/ADO MCP servers ALSO load in the
      same run (merge): add `mcp__*` is NOT used; instead verify by asking a Slack
      question with the appropriate allowlist entry. Record the exact server
      prefixes observed (`claude mcp list` or the run's tool list) — Plan 2 needs
      them for the allowlist.
- [ ] Update plan **Status** line to `Complete`. Commit: `docs(voice): plan 1 e2e verified`.

---

## Self-review notes (done while writing)

- **Spec coverage:** §4.2 (MCP server), §7 (mcp-config/allowlist), §4.4 partial
  (the `/agent/voice` surface). Router/brain/audio are Plans 2–3.
- **No placeholders:** all tasks show real code + exact commands.
- **Type consistency:** `VoiceDataProviders`, `ToolCtx`, `buildVoiceMcpConfig`
  names match across tasks 3/5/6/8.
- **Versions:** `@modelcontextprotocol/sdk@1.29.0` validated against npm
  2026-06-26; Task 1 re-confirms with `npm view` before install.

## Assumptions & checkpoints

- **SDK API surface** (`McpServer.registerTool` / `inputSchema`) can differ by
  version → Task 7 confirms with a one-liner before finalising.
- **`NotificationItem.read`** field name → Task 5 confirms via `grep`.
- **Exact MCP server prefixes** for Slack/Notion/ADO → captured in Task 9 for
  Plan 2's allowlist.
- **`claude -p` working directory** for `--resume` continuity → decided in Plan 2.
