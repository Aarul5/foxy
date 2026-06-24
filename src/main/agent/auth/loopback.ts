// Foxy Agent — loopback redirect receiver for the desktop OAuth flow.
//
// Binds an ephemeral port on 127.0.0.1, hands back the redirect URI to use in
// the authorize request, and resolves once the IdP redirects back with the
// authorization code. This is the standard "native app" redirect mechanism
// and matches the "Mobile and desktop applications" platform (http://localhost)
// in the Entra app registration.

import * as http from "http";

export interface LoopbackResult {
  code: string;
  state: string;
}

export class LoopbackReceiver {
  private server: http.Server | null = null;
  private readonly path: string;
  private readonly codePromise: Promise<LoopbackResult>;
  private resolveCode!: (r: LoopbackResult) => void;
  private rejectCode!: (e: Error) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: { path?: string } = {}) {
    this.path = opts.path ?? "/callback";
    this.codePromise = new Promise<LoopbackResult>((res, rej) => {
      this.resolveCode = res;
      this.rejectCode = rej;
    });
  }

  /** Start listening; resolves with the redirect URI to register/use. */
  start(host = "127.0.0.1"): Promise<string> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", `http://${host}`);
        if (url.pathname !== this.path) {
          res.writeHead(404);
          res.end();
          return;
        }
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const error = url.searchParams.get("error");
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><body style='font-family:sans-serif'>Sign-in complete. You can close this window.</body></html>",
        );
        if (error) {
          this.rejectCode(new Error(`OAuth error: ${error}`));
        } else if (code && state) {
          this.resolveCode({ code, state });
        } else {
          this.rejectCode(new Error("callback missing code/state"));
        }
      });
      server.on("error", reject);
      server.listen(0, host, () => {
        this.server = server;
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve(`http://${host}:${port}${this.path}`);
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
