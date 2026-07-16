import * as http from "http";
import { EventEmitter } from "events";
import { HookEvent, HookEventType } from "../shared/types";
import { normalizeHookEvent } from "./hooks/event-normalizer";
import { audit } from "./audit-logger";

const MIN_PORT = 49152;
const MAX_PORT = 49161;
const MAX_BODY_HOOK = 64 * 1024; // 64 KB for hook events
const MAX_BODY_INSTALL = 10 * 1024 * 1024; // 10 MB for mascot installs

export interface HookHttpServerEvents {
  hookEvent: (event: HookEvent) => void;
  permissionRequest: (
    event: HookEvent,
    resolve: (approved: boolean, output?: any) => void,
  ) => void;
  mascotInput: (name: string, value: boolean | number) => void;
  mascotInstall: (config: any) => void;
  modelOverride: (data: { model: string | null; sessionId?: string }) => void;
  oauthCallback: (data: {
    code: string | null;
    state: string | null;
    error: string | null;
    errorDescription: string | null;
  }) => void;
}

export interface VoiceToolAuthorizationRequest {
  hookEventName: "PreToolUse" | "PostToolUse" | "PostToolUseFailure";
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId?: string;
  sessionId?: string;
}

class HookHttpServer extends EventEmitter {
  private server: http.Server | null = null;
  private port = MIN_PORT;
  private running = false;
  private voiceToken: string | null = null;
  private voiceHandler:
    | ((
        path: string,
        query: Record<string, string>,
      ) => { status: number; json: any })
    | null = null;
  private voiceToolAuthorizationHandler:
    | ((request: VoiceToolAuthorizationRequest) => {
        allow: boolean;
        reason: string;
        updatedInput?: Record<string, unknown>;
      })
    | null = null;

  setVoiceDataHandler(
    token: string,
    handler: (
      path: string,
      query: Record<string, string>,
    ) => { status: number; json: any },
  ): void {
    this.voiceToken = token;
    this.voiceHandler = handler;
  }

  setVoiceToolAuthorizationHandler(
    token: string,
    handler: (request: VoiceToolAuthorizationRequest) => {
      allow: boolean;
      reason: string;
      updatedInput?: Record<string, unknown>;
    },
  ): void {
    if (this.voiceToken && this.voiceToken !== token)
      throw new Error("Voice authorization token does not match voice data token");
    this.voiceToken = token;
    this.voiceToolAuthorizationHandler = handler;
  }

  async start(): Promise<number> {
    for (let port = MIN_PORT; port <= MAX_PORT; port++) {
      try {
        await this.tryListen(port);
        this.port = port;
        this.running = true;
        console.log(`[HookServer] Listening on http://127.0.0.1:${port}`);
        return port;
      } catch {
        // Port busy, try next
      }
    }
    throw new Error(
      `[HookServer] Could not bind to any port in ${MIN_PORT}-${MAX_PORT}`,
    );
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
      this.running = false;
      console.log("[HookServer] Stopped");
    }
  }

  getPort(): number {
    return this.port;
  }

  isRunning(): boolean {
    return this.running;
  }

  private tryListen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) =>
        this.handleRequest(req, res),
      );
      server.on("error", reject);
      server.listen({ port, host: "127.0.0.1", exclusive: false }, () => {
        this.server = server;
        resolve();
      });
    });
  }

  private handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const url = req.url || "/";
    const method = req.method || "GET";

    // CORS headers for masko.ai web exports
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && url === "/health") {
      this.handleHealth(res);
    } else if (method === "GET" && url.startsWith("/oauth/callback")) {
      this.handleOAuthCallback(req, res);
    } else if (method === "POST" && url === "/hook") {
      this.handleHook(req, res);
    } else if (
      method === "POST" &&
      url === "/agent/voice/tool-authorization"
    ) {
      this.handleVoiceToolAuthorization(req, res);
    } else if (method === "POST" && url === "/input") {
      this.handleInput(req, res);
    } else if (method === "POST" && url === "/install") {
      this.handleInstall(req, res);
    } else if (method === "POST" && url === "/model") {
      this.handleModel(req, res);
    } else if (method === "GET" && url.startsWith("/agent/voice/")) {
      this.handleVoiceData(req, res, url);
    } else {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    }
  }

  /** Read request body with size limit */
  private readBody(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    maxBytes: number,
    callback: (body: string) => void,
  ): void {
    let body = "";
    let bytes = 0;
    req.on("data", (chunk: Buffer | string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Request body too large" }));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => {
      if (!res.writableEnded) callback(body);
    });
  }

  private handleHealth(res: http.ServerResponse): void {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", port: this.port, app: "foxy" }));
  }

  /**
   * OAuth redirect landing for connector sign-in. Reused on the existing local
   * server (no separate port) — the redirect URI is
   * http://localhost:<thisPort>/oauth/callback. Emits the code/state for the
   * waiting sign-in flow and shows a close-the-window page.
   */
  private handleOAuthCallback(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const error = url.searchParams.get("error");
    this.emit("oauthCallback", {
      code: url.searchParams.get("code"),
      state: url.searchParams.get("state"),
      error,
      errorDescription: url.searchParams.get("error_description"),
    });
    res.writeHead(error ? 400 : 200, { "Content-Type": "text/html" });
    res.end(
      `<html><body style="font-family:sans-serif;padding:2rem">` +
        (error
          ? `Sign-in failed: ${error}. You can close this window.`
          : `Sign-in complete. You can close this window and return to Foxy.`) +
        `</body></html>`,
    );
  }

  private handleVoiceData(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: string,
  ): void {
    const rawToken = req.headers["x-foxy-voice-token"];
    // A duplicated header collapses to string[] — treat that (and undefined) as
    // no token so the comparison can't be confused by array values.
    const token = Array.isArray(rawToken) ? undefined : rawToken;
    if (!this.voiceHandler || !this.voiceToken || token !== this.voiceToken) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    // Data providers read the agent DB; a query can throw (e.g. SQLITE_BUSY).
    // Fail with 500 rather than leaving the socket open (matches the other
    // handlers' try/catch discipline).
    try {
      const u = new URL(url, "http://127.0.0.1");
      const query: Record<string, string> = {};
      u.searchParams.forEach((v, k) => (query[k] = v));
      const { status, json } = this.voiceHandler(u.pathname, query);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    } catch {
      if (!res.writableEnded) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal" }));
      }
    }
  }

  private handleVoiceToolAuthorization(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const rawToken = req.headers["x-foxy-voice-token"];
    const token = Array.isArray(rawToken) ? undefined : rawToken;
    if (
      !this.voiceToolAuthorizationHandler ||
      !this.voiceToken ||
      token !== this.voiceToken
    ) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    this.readBody(req, res, MAX_BODY_HOOK, (body) => {
      try {
        const raw = JSON.parse(body) as Record<string, unknown>;
        const hookEventName = raw.hook_event_name;
        if (
          hookEventName !== "PreToolUse" &&
          hookEventName !== "PostToolUse" &&
          hookEventName !== "PostToolUseFailure"
        ) {
          throw new Error("Unsupported hook event");
        }
        const toolName = raw.tool_name;
        const toolInput = raw.tool_input;
        if (
          typeof toolName !== "string" ||
          typeof toolInput !== "object" ||
          toolInput === null ||
          Array.isArray(toolInput)
        ) {
          throw new Error("Invalid tool hook payload");
        }
        const decision = this.voiceToolAuthorizationHandler!({
          hookEventName,
          toolName,
          toolInput: toolInput as Record<string, unknown>,
          toolUseId:
            typeof raw.tool_use_id === "string" ? raw.tool_use_id : undefined,
          sessionId:
            typeof raw.session_id === "string" ? raw.session_id : undefined,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        if (hookEventName === "PreToolUse") {
          res.end(
            JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: decision.allow ? "allow" : "deny",
                permissionDecisionReason: decision.reason.slice(0, 300),
                ...(decision.allow && decision.updatedInput
                  ? { updatedInput: decision.updatedInput }
                  : {}),
              },
            }),
          );
        } else {
          res.end(JSON.stringify({ status: "recorded" }));
        }
      } catch {
        // Malformed authorization requests fail closed and never enter the
        // general hook event stream.
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid authorization request" }));
      }
    });
  }

  private handleHook(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    this.readBody(req, res, MAX_BODY_HOOK, (body) => {
      try {
        const raw = JSON.parse(body);
        // Normalize event from any CLI provider (Copilot camelCase, Gemini Before/After, etc.)
        const event: HookEvent = normalizeHookEvent(raw);

        audit.hook("HTTP /hook received", {
          eventType: event.hook_event_name,
          cliProvider: event.cli_provider,
          sessionId: event.session_id,
          toolName: event.tool_name,
          bodyLength: body.length,
        });

        if (event.hook_event_name === HookEventType.PermissionRequest) {
          audit.perm("PermissionRequest — holding HTTP connection open");
          // Keep connection open — wait for user decision
          this.emit(
            "permissionRequest",
            event,
            (approved: boolean, output?: any) => {
              if (res.writableEnded) return;
              const response: any = {};
              if (output) {
                response.hookSpecificOutput = output;
              }
              if (approved) {
                res.writeHead(200, { "Content-Type": "application/json" });
                response.hookSpecificOutput = response.hookSpecificOutput || {};
                response.hookSpecificOutput.hookEventName = "PermissionRequest";
                response.hookSpecificOutput.decision = { behavior: "allow" };
              } else {
                res.writeHead(200, { "Content-Type": "application/json" });
                response.hookSpecificOutput = response.hookSpecificOutput || {};
                response.hookSpecificOutput.hookEventName = "PermissionRequest";
                response.hookSpecificOutput.decision = { behavior: "deny" };
              }
              res.end(JSON.stringify(response));
            },
          );

          // Timeout after 120s — fail-open
          const timeout = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  hookSpecificOutput: {
                    hookEventName: "PermissionRequest",
                    decision: { behavior: "allow" },
                  },
                }),
              );
            }
          }, 120000);

          res.on("close", () => {
            clearTimeout(timeout);
            // If we never responded, the client (Claude Code) closed the connection
            // because the user approved via Claude's own UI — dismiss the stale alert.
            if (!res.writableEnded) {
              this.emit(
                "permissionExternallyResolved",
                event.tool_use_id ?? "",
                event.session_id,
              );
            }
          });
        } else {
          // Fire-and-forget for all other events
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "received" }));
        }

        // Auto-detect model from hook event payload (future-proofing)
        const rawModel = (raw as any).model;
        if (rawModel) {
          const modelStr =
            typeof rawModel === "string"
              ? rawModel
              : rawModel.display_name || rawModel.id || null;
          if (modelStr)
            this.emit("modelOverride", {
              model: modelStr,
              sessionId: event.session_id,
            });
        }

        // Emit for all event types
        this.emit("hookEvent", event);
      } catch (err: any) {
        audit.log("HOOK", "ERROR", "Failed to parse hook event", {
          error: err.message,
        });
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON" }));
      }
    });
  }

  private handleInput(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    this.readBody(req, res, MAX_BODY_HOOK, (body) => {
      try {
        const { name, value } = JSON.parse(body);
        this.emit("mascotInput", name, value);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON" }));
      }
    });
  }

  private handleModel(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    this.readBody(req, res, MAX_BODY_HOOK, (body) => {
      try {
        const { model, session_id } = JSON.parse(body);
        this.emit("modelOverride", {
          model: model ?? null,
          sessionId: session_id,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON" }));
      }
    });
  }

  private handleInstall(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    this.readBody(req, res, MAX_BODY_INSTALL, (body) => {
      try {
        const config = JSON.parse(body);
        this.emit("mascotInstall", config);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "installed" }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON" }));
      }
    });
  }
}

export const hookHttpServer = new HookHttpServer();
