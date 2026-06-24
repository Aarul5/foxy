// Foxy Agent — Microsoft Graph (Entra) OAuth, desktop public-client flow.
//
// Authorization-code + PKCE, no client secret. offline_access yields a refresh
// token so the agent runs headless after one interactive sign-in. Network and
// clock are injectable so token exchange/refresh and the silent-refresh
// provider are deterministically testable; the only non-headless step is the
// human Microsoft login (modeled via an injected openUrl).

import { TokenStore, TokenBundle } from "../secrets";
import { generatePkce, randomState, Pkce } from "./pkce";

export const MSGRAPH_CONNECTOR = "msgraph";

const DEFAULT_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "User.Read",
  "Calendars.Read",
];

export interface AuthFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}
export type AuthFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<AuthFetchResponse>;

export interface MsGraphAuthConfig {
  clientId: string;
  /** Tenant id, or "organizations" / "common". Default "organizations". */
  tenant?: string;
  scopes?: string[];
  fetchFn?: AuthFetch;
  /** Injectable clock for deterministic expiry. Default Date.now. */
  now?: () => number;
}

interface TokenEndpointResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

export interface ExchangeResult {
  bundle: TokenBundle;
  account: string | null;
}

function defaultFetch(): AuthFetch {
  return (url, init) =>
    (
      globalThis.fetch as unknown as (
        u: string,
        i: unknown,
      ) => Promise<AuthFetchResponse>
    )(url, init);
}

/** Decode the preferred username/email from an id_token without verifying it. */
export function accountFromIdToken(idToken?: string): string | null {
  if (!idToken) return null;
  const parts = idToken.split(".");
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(
      parts[1].replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8");
    const claims = JSON.parse(json) as Record<string, unknown>;
    const id = claims.preferred_username ?? claims.email ?? claims.upn ?? null;
    return typeof id === "string" ? id.toLowerCase() : null;
  } catch {
    return null;
  }
}

export class MsGraphAuth {
  private readonly clientId: string;
  private readonly tenant: string;
  private readonly scopes: string[];
  private readonly fetchFn: AuthFetch;
  private readonly now: () => number;

  constructor(config: MsGraphAuthConfig) {
    this.clientId = config.clientId;
    this.tenant = config.tenant ?? "organizations";
    this.scopes = config.scopes ?? DEFAULT_SCOPES;
    this.fetchFn = config.fetchFn ?? defaultFetch();
    this.now = config.now ?? (() => Date.now());
  }

  private authorizeEndpoint(): string {
    return `https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/authorize`;
  }
  private tokenEndpoint(): string {
    return `https://login.microsoftonline.com/${this.tenant}/oauth2/v2.0/token`;
  }

  buildAuthUrl(state: string, pkce: Pkce, redirectUri: string): string {
    const p = new URLSearchParams({
      client_id: this.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      response_mode: "query",
      scope: this.scopes.join(" "),
      state,
      code_challenge: pkce.challenge,
      code_challenge_method: pkce.method,
    });
    return `${this.authorizeEndpoint()}?${p.toString()}`;
  }

  async exchangeCode(
    code: string,
    verifier: string,
    redirectUri: string,
  ): Promise<ExchangeResult> {
    const body = new URLSearchParams({
      client_id: this.clientId,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      scope: this.scopes.join(" "),
    });
    const data = await this.tokenRequest(body);
    return {
      bundle: this.toBundle(data),
      account: accountFromIdToken(data.id_token),
    };
  }

  async refresh(refreshToken: string): Promise<TokenBundle> {
    const body = new URLSearchParams({
      client_id: this.clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      scope: this.scopes.join(" "),
    });
    return this.toBundle(await this.tokenRequest(body));
  }

  private async tokenRequest(
    body: URLSearchParams,
  ): Promise<TokenEndpointResponse> {
    const res = await this.fetchFn(this.tokenEndpoint(), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = (await res.json()) as TokenEndpointResponse;
    if (!res.ok || data.error) {
      throw new Error(
        `[msgraph] token endpoint ${res.status}: ${data.error_description ?? data.error ?? "unknown error"}`,
      );
    }
    return data;
  }

  private toBundle(data: TokenEndpointResponse): TokenBundle {
    if (!data.access_token) {
      throw new Error("[msgraph] token response missing access_token");
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? undefined,
      scopes: data.scope ? data.scope.split(" ") : this.scopes,
      expiresAt: this.now() + Number(data.expires_in ?? 0) * 1000,
    };
  }
}

/**
 * Build the getAccessToken provider the Graph clients consume. Returns a valid
 * access token, transparently refreshing (and persisting) when expired. Fails
 * with a clear "sign in" / "re-auth" error when it cannot.
 */
export function createAccessTokenProvider(
  auth: MsGraphAuth,
  tokenStore: TokenStore,
  account: string,
): () => Promise<string> {
  return async () => {
    const meta = tokenStore.getMetadata(MSGRAPH_CONNECTOR, account);
    if (!meta) {
      throw new Error(`[msgraph] no token for ${account} — sign in first`);
    }
    if (!tokenStore.isExpired(MSGRAPH_CONNECTOR, account)) {
      const t = tokenStore.getToken(MSGRAPH_CONNECTOR, account);
      if (t) return t.accessToken;
    }
    const current = tokenStore.getToken(MSGRAPH_CONNECTOR, account);
    if (!current?.refreshToken) {
      tokenStore.markStatus(MSGRAPH_CONNECTOR, account, "needs_reauth");
      throw new Error(
        `[msgraph] token for ${account} expired, no refresh token — re-auth required`,
      );
    }
    const refreshed = await auth.refresh(current.refreshToken);
    tokenStore.saveToken(MSGRAPH_CONNECTOR, account, {
      accessToken: refreshed.accessToken,
      // Entra may omit a new refresh token on refresh — keep the existing one.
      refreshToken: refreshed.refreshToken ?? current.refreshToken,
      scopes: refreshed.scopes,
      expiresAt: refreshed.expiresAt,
      refreshExpiresAt: refreshed.refreshExpiresAt,
    });
    return refreshed.accessToken;
  };
}

/**
 * Supplies the OAuth redirect URI and awaits the authorization code. This is
 * injected so the redirect mechanism is decoupled from auth — in the app it is
 * backed by Foxy's existing local HTTP server (no separate port); in tests it
 * is a stub.
 */
export interface RedirectCoordinator {
  /** The redirect URI to send on the authorize request (must be registered). */
  redirectUri: string;
  /** Resolve once the IdP redirects back with a code matching `state`. */
  waitForCode(
    state: string,
    timeoutMs?: number,
  ): Promise<{ code: string; state: string }>;
}

export interface SignInOptions {
  coordinator: RedirectCoordinator;
  /** Opens the system browser at the given URL (Electron shell.openExternal in prod). */
  openUrl: (url: string) => void;
  /** Used if the id_token has no usable username claim. */
  fallbackAccount?: string;
  timeoutMs?: number;
}

/**
 * Run the interactive sign-in: open the authorize URL, await the code via the
 * injected coordinator, verify state, exchange for tokens, and persist them.
 * Returns the resolved account identity (used as the token-store key).
 */
export async function signIn(
  auth: MsGraphAuth,
  tokenStore: TokenStore,
  opts: SignInOptions,
): Promise<{ account: string }> {
  const pkce = generatePkce();
  const state = randomState();
  const redirectUri = opts.coordinator.redirectUri;

  opts.openUrl(auth.buildAuthUrl(state, pkce, redirectUri));
  const { state: returnedState, code } = await opts.coordinator.waitForCode(
    state,
    opts.timeoutMs,
  );
  if (returnedState !== state) {
    throw new Error("[msgraph] state mismatch — possible CSRF, aborting");
  }
  const { bundle, account } = await auth.exchangeCode(
    code,
    pkce.verifier,
    redirectUri,
  );
  const resolved = account ?? opts.fallbackAccount;
  if (!resolved) {
    throw new Error("[msgraph] could not determine account identity");
  }
  tokenStore.saveToken(MSGRAPH_CONNECTOR, resolved, bundle);
  return { account: resolved };
}
