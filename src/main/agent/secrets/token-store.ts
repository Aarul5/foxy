// Foxy Agent — OAuth token store.
//
// Storage topology (per the feasibility research's security requirement):
//   - oauth_tokens table  → METADATA ONLY (connector, account, scopes,
//     expiry, status, secret_ref). Never a token value.
//   - secret_ref          → a random id naming a ciphertext file under
//     secretsDir. The file content is OS-key-encrypted (safeStorage).
//
// Result: the SQLite DB never contains a plaintext (or even ciphertext) token,
// and a stolen DB file alone yields no credentials.

import type Database from "better-sqlite3";
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { Encryptor } from "./encryptor";

export interface TokenBundle {
  accessToken: string;
  refreshToken?: string;
  scopes?: string[];
  /** Access-token expiry, epoch ms. */
  expiresAt?: number;
  /** Refresh-token expiry, epoch ms (rotating refresh tokens). */
  refreshExpiresAt?: number;
}

export interface TokenMetadata {
  connector: string;
  account: string;
  scopes: string[] | null;
  expiresAt: number | null;
  refreshExpiresAt: number | null;
  status: string;
}

interface MetadataRow {
  connector: string;
  account: string;
  scopes: string | null;
  expires_at: number | null;
  refresh_expires_at: number | null;
  status: string;
  secret_ref: string;
}

export class TokenStore {
  constructor(
    private readonly db: Database.Database,
    private readonly enc: Encryptor,
    private readonly secretsDir: string,
  ) {
    if (!fs.existsSync(secretsDir)) {
      fs.mkdirSync(secretsDir, { recursive: true });
    }
  }

  /**
   * Persist (or update) a token for a connector account. Fails CLOSED: if OS
   * encryption is unavailable, it refuses rather than writing plaintext.
   */
  saveToken(connector: string, account: string, bundle: TokenBundle): void {
    if (!this.enc.isAvailable()) {
      throw new Error(
        "[TokenStore] OS encryption unavailable — refusing to persist tokens in plaintext",
      );
    }
    const now = Date.now();
    const existing = this.metaRow(connector, account);
    const secretRef = existing?.secret_ref ?? randomUUID();

    const cipher = this.enc.encryptToString(
      JSON.stringify({
        accessToken: bundle.accessToken,
        refreshToken: bundle.refreshToken ?? null,
      }),
    );
    fs.writeFileSync(this.secretFile(secretRef), cipher, {
      encoding: "utf-8",
      mode: 0o600,
    });

    const scopes = bundle.scopes?.join(" ") ?? null;
    if (existing) {
      this.db
        .prepare(
          `UPDATE oauth_tokens SET scopes=?, expires_at=?, refresh_expires_at=?, status='active', updated_at=?
           WHERE connector=? AND account=?`,
        )
        .run(
          scopes,
          bundle.expiresAt ?? null,
          bundle.refreshExpiresAt ?? null,
          now,
          connector,
          account,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO oauth_tokens
             (connector, account, scopes, expires_at, refresh_expires_at, status, secret_ref, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          connector,
          account,
          scopes,
          bundle.expiresAt ?? null,
          bundle.refreshExpiresAt ?? null,
          secretRef,
          now,
          now,
        );
    }
  }

  /** Read and decrypt a token bundle, or null if not stored. */
  getToken(connector: string, account: string): TokenBundle | null {
    const row = this.metaRow(connector, account);
    if (!row) return null;
    const file = this.secretFile(row.secret_ref);
    if (!fs.existsSync(file)) return null;
    const secret = JSON.parse(
      this.enc.decryptFromString(fs.readFileSync(file, "utf-8")),
    ) as { accessToken: string; refreshToken: string | null };
    return {
      accessToken: secret.accessToken,
      refreshToken: secret.refreshToken ?? undefined,
      scopes: row.scopes ? row.scopes.split(" ") : undefined,
      expiresAt: row.expires_at ?? undefined,
      refreshExpiresAt: row.refresh_expires_at ?? undefined,
    };
  }

  /** Metadata only — never touches the secret file. Safe to log/surface. */
  getMetadata(connector: string, account: string): TokenMetadata | null {
    const row = this.metaRow(connector, account);
    return row ? this.toMetadata(row) : null;
  }

  listAccounts(): TokenMetadata[] {
    const rows = this.db
      .prepare("SELECT * FROM oauth_tokens ORDER BY connector, account")
      .all() as MetadataRow[];
    return rows.map((r) => this.toMetadata(r));
  }

  /** Update lifecycle status (e.g. 'expired' | 'revoked' | 'needs_reauth'). */
  markStatus(connector: string, account: string, status: string): void {
    this.db
      .prepare(
        "UPDATE oauth_tokens SET status=?, updated_at=? WHERE connector=? AND account=?",
      )
      .run(status, Date.now(), connector, account);
  }

  /** Remove both the metadata row and its ciphertext file. */
  deleteToken(connector: string, account: string): void {
    const row = this.metaRow(connector, account);
    if (!row) return;
    try {
      fs.unlinkSync(this.secretFile(row.secret_ref));
    } catch {
      /* file may already be gone */
    }
    this.db
      .prepare("DELETE FROM oauth_tokens WHERE connector=? AND account=?")
      .run(connector, account);
  }

  /**
   * True if the access token is missing, or expires within skewMs (default 60s).
   * Drives proactive silent refresh before a call.
   */
  isExpired(connector: string, account: string, skewMs = 60_000): boolean {
    const row = this.metaRow(connector, account);
    if (!row) return true;
    if (row.expires_at == null) return false; // no known expiry → treat as valid
    return row.expires_at - skewMs <= Date.now();
  }

  private metaRow(connector: string, account: string): MetadataRow | undefined {
    return this.db
      .prepare("SELECT * FROM oauth_tokens WHERE connector=? AND account=?")
      .get(connector, account) as MetadataRow | undefined;
  }

  private toMetadata(row: MetadataRow): TokenMetadata {
    return {
      connector: row.connector,
      account: row.account,
      scopes: row.scopes ? row.scopes.split(" ") : null,
      expiresAt: row.expires_at,
      refreshExpiresAt: row.refresh_expires_at,
      status: row.status,
    };
  }

  private secretFile(ref: string): string {
    return path.join(this.secretsDir, ref + ".enc");
  }
}
