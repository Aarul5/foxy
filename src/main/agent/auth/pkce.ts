// Foxy Agent — PKCE (RFC 7636) for the OAuth authorization-code flow.
//
// A desktop public client (no client secret) uses PKCE: a random verifier is
// kept locally; its S256 challenge is sent on the authorize request and the
// verifier is presented at token exchange to prove the same client.

import { randomBytes, createHash } from "crypto";

function base64url(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export interface Pkce {
  verifier: string;
  challenge: string;
  method: "S256";
}

export function generatePkce(): Pkce {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge, method: "S256" };
}

/** Opaque anti-CSRF value echoed back on the redirect and verified. */
export function randomState(): string {
  return base64url(randomBytes(16));
}
