// Foxy Agent — loopback redirect receiver for the desktop OAuth flow.
//
// Binds an ephemeral port on 127.0.0.1 and hands back the redirect URI to use
// in the authorize request. The redirect URI is a bare host:port with no path
// (`http://127.0.0.1:<port>`) so it pairs with a simple registered reply URL of
// `http://127.0.0.1` — the Microsoft identity platform ignores the port for
// loopback addresses during matching. Register that URI under the app's
// "Mobile and desktop applications" platform.

import * as http from "http";

export interface LoopbackResult {
  code: string;
  state: string;
}

const HOST = "127.0.0.1";

export class LoopbackReceiver {
  private server: http.Server | null = null;
  private readonly codePromise: Promise<LoopbackResult>;
  private resolveCode!: (r: LoopbackResult) => void;
  private rejectCode!: (e: Error) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.codePromise = new Promise<LoopbackResult>((res, rej) => {
      this.resolveCode = res;
      this.rejectCode = rej;
    });
  }

  /** Start listening; resolves with the bare loopback redirect URI to use. */
  start(): Promise<string> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        // Base host is only used to parse the query string; the real port is
        // irrelevant for reading search params.
        const url = new URL(req.url ?? "/", `http://${HOST}`);
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const error = url.searchParams.get("error");
        const errorDesc = url.searchParams.get("error_description");

        if (error) {
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end(
            `<html><body style='font-family:sans-serif'>Sign-in failed: ${error}. You can close this window.</body></html>`,
          );
          this.rejectCode(
            new Error(
              `OAuth error: ${error}${errorDesc ? ` — ${errorDesc}` : ""}`,
            ),
          );
          return;
        }
        if (code && state) {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(
            "<html><body style='font-family:sans-serif'>Sign-in complete. You can close this window.</body></html>",
          );
          this.resolveCode({ code, state });
          return;
        }
        // Other requests (favicon, etc.) — acknowledge without resolving.
        res.writeHead(204);
        res.end();
      });
      server.on("error", reject);
      server.listen(0, HOST, () => {
        this.server = server;
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve(`http://${HOST}:${port}`);
      });
    });
  }

  /** Resolve with the captured code, or reject after timeoutMs. */
  waitForCode(timeoutMs = 300_000): Promise<LoopbackResult> {
    const timeout = new Promise<LoopbackResult>((_, rej) => {
      this.timer = setTimeout(
        () => rej(new Error("sign-in timed out")),
        timeoutMs,
      );
    });
    return Promise.race([this.codePromise, timeout]).finally(() => {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      this.server = null;
    });
  }
}
