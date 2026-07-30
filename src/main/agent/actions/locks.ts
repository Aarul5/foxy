import {
  createHash,
  randomUUID,
  timingSafeEqual,
} from "crypto";
import type Database from "better-sqlite3";
import {
  TERMINAL_ACTION_STATES,
  type ActionResource,
} from "./contracts";
import { SqliteActionJournal } from "./journal";

export interface ActionResourceLease {
  transactionId: string;
  resourceKeys: string[];
  leaseToken: string;
  acquiredAt: number;
  expiresAt: number;
}

type LeaseRow = {
  resource_key: string;
  transaction_id: string;
  lease_token_hash: string;
  acquired_at: number;
  expires_at: number;
  updated_at: number;
};

export class ActionResourceConflictError extends Error {
  constructor(
    readonly resourceKey: string,
    readonly holderTransactionId: string,
  ) {
    super(
      `Action resource ${resourceKey} is held by ${holderTransactionId}`,
    );
    this.name = "ActionResourceConflictError";
  }
}

export interface ActionResourceLockManagerOptions {
  now?: () => number;
  idFactory?: () => string;
  leaseMs?: number;
}

/**
 * SQLite-backed ordered leases. All requested resources are sorted and
 * acquired in one transaction, so partial acquisition and lock-order
 * deadlocks are impossible.
 */
export class ActionResourceLockManager {
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly leaseMs: number;

  constructor(
    private readonly db: Database.Database,
    private readonly journal: SqliteActionJournal,
    options: ActionResourceLockManagerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.leaseMs = Math.max(
      1_000,
      Math.min(5 * 60_000, options.leaseMs ?? 30_000),
    );
  }

  acquire(
    transactionId: string,
    resources: readonly ActionResource[],
  ): ActionResourceLease {
    assertId(transactionId, "transactionId");
    const transaction = this.journal.require(transactionId);
    if (TERMINAL_ACTION_STATES.has(transaction.state)) {
      throw new Error(
        `Terminal action ${transactionId} cannot acquire resources`,
      );
    }
    const keys = normalizeResourceKeys(resources);
    if (keys.length === 0) {
      throw new Error("Action must resolve at least one resource");
    }
    const now = this.now();
    const expiresAt = now + this.leaseMs;
    const leaseToken = this.idFactory();
    assertId(leaseToken, "leaseToken");
    const tokenHash = hashLeaseToken(
      transactionId,
      leaseToken,
    );
    const acquire = this.db.transaction(() => {
      const existingOwn = this.db
        .prepare(
          `SELECT resource_key FROM action_resource_leases
           WHERE transaction_id = ? AND expires_at > ?
           LIMIT 1`,
        )
        .get(transactionId, now) as
        | { resource_key: string }
        | undefined;
      if (existingOwn) {
        throw new Error(
          "Action transaction already holds an active resource lease",
        );
      }
      for (const key of keys) {
        const row = this.db
          .prepare(
            `SELECT * FROM action_resource_leases
             WHERE resource_key = ?`,
          )
          .get(key) as LeaseRow | undefined;
        if (
          row &&
          row.transaction_id !== transactionId &&
          row.expires_at > now
        ) {
          throw new ActionResourceConflictError(
            key,
            row.transaction_id,
          );
        }
      }
      this.db
        .prepare(
          `DELETE FROM action_resource_leases
           WHERE expires_at <= ?`,
        )
        .run(now);
      for (const key of keys) {
        this.db
          .prepare(
            `INSERT INTO action_resource_leases (
              resource_key, transaction_id, lease_token_hash,
              acquired_at, expires_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(resource_key) DO UPDATE SET
              transaction_id = excluded.transaction_id,
              lease_token_hash = excluded.lease_token_hash,
              acquired_at = excluded.acquired_at,
              expires_at = excluded.expires_at,
              updated_at = excluded.updated_at`,
          )
          .run(
            key,
            transactionId,
            tokenHash,
            now,
            expiresAt,
            now,
          );
      }
    });
    acquire();
    return {
      transactionId,
      resourceKeys: keys,
      leaseToken,
      acquiredAt: now,
      expiresAt,
    };
  }

  renew(lease: ActionResourceLease): ActionResourceLease {
    validateLease(lease);
    const now = this.now();
    if (now >= lease.expiresAt) {
      throw new Error("Action resource lease expired");
    }
    const nextExpiry = now + this.leaseMs;
    const expectedHash = hashLeaseToken(
      lease.transactionId,
      lease.leaseToken,
    );
    const renew = this.db.transaction(() => {
      for (const key of lease.resourceKeys) {
        const row = this.requireLeaseRow(key);
        if (
          row.transaction_id !== lease.transactionId ||
          row.expires_at <= now ||
          !safeHashEqual(row.lease_token_hash, expectedHash)
        ) {
          throw new Error("Action resource lease ownership changed");
        }
      }
      const placeholders = lease.resourceKeys
        .map(() => "?")
        .join(",");
      const updated = this.db
        .prepare(
          `UPDATE action_resource_leases
           SET expires_at = ?, updated_at = ?
           WHERE transaction_id = ?
             AND resource_key IN (${placeholders})
             AND lease_token_hash = ?`,
        )
        .run(
          nextExpiry,
          now,
          lease.transactionId,
          ...lease.resourceKeys,
          expectedHash,
        );
      if (updated.changes !== lease.resourceKeys.length) {
        throw new Error("Action resource lease renewal incomplete");
      }
    });
    renew();
    return { ...lease, expiresAt: nextExpiry };
  }

  release(lease: ActionResourceLease): number {
    validateLease(lease);
    const tokenHash = hashLeaseToken(
      lease.transactionId,
      lease.leaseToken,
    );
    const placeholders = lease.resourceKeys
      .map(() => "?")
      .join(",");
    const removed = this.db
      .prepare(
        `DELETE FROM action_resource_leases
         WHERE transaction_id = ?
           AND resource_key IN (${placeholders})
           AND lease_token_hash = ?`,
      )
      .run(
        lease.transactionId,
        ...lease.resourceKeys,
        tokenHash,
      );
    return removed.changes;
  }

  reapExpired(now = this.now()): number {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("Invalid action lease reaper time");
    }
    return this.db
      .prepare(
        "DELETE FROM action_resource_leases WHERE expires_at <= ?",
      )
      .run(now).changes;
  }

  listForTransaction(transactionId: string): string[] {
    assertId(transactionId, "transactionId");
    return (
      this.db
        .prepare(
          `SELECT resource_key FROM action_resource_leases
           WHERE transaction_id = ?
           ORDER BY resource_key`,
        )
        .all(transactionId) as Array<{ resource_key: string }>
    ).map((row) => row.resource_key);
  }

  private requireLeaseRow(resourceKey: string): LeaseRow {
    const row = this.db
      .prepare(
        `SELECT * FROM action_resource_leases
         WHERE resource_key = ?`,
      )
      .get(resourceKey) as LeaseRow | undefined;
    if (!row) throw new Error("Action resource lease missing");
    return row;
  }
}

export function normalizeResourceKeys(
  resources: readonly ActionResource[],
): string[] {
  if (
    !Array.isArray(resources) ||
    resources.length > 64
  ) {
    throw new Error("Invalid action resources");
  }
  const normalized = resources.map((resource) => {
    if (
      !resource ||
      ![
        "workspace",
        "file",
        "application",
        "browser_domain",
        "connector_account",
        "other",
      ].includes(resource.kind) ||
      typeof resource.key !== "string" ||
      resource.key.trim().length < 1 ||
      resource.key.length > 384 ||
      /[\u0000-\u001f\u007f]/u.test(resource.key) ||
      typeof resource.displayRef !== "string" ||
      resource.displayRef.length > 500
    ) {
      throw new Error("Invalid action resource");
    }
    return `${resource.kind}:${resource.key
      .normalize("NFC")
      .replace(/\\/g, "/")
      .replace(/\/+/g, "/")
      .trim()}`;
  });
  return [...new Set(normalized)].sort((left, right) =>
    left.localeCompare(right),
  );
}

function validateLease(lease: ActionResourceLease): void {
  if (
    !lease ||
    !ID.test(lease.transactionId) ||
    !ID.test(lease.leaseToken) ||
    !Array.isArray(lease.resourceKeys) ||
    lease.resourceKeys.length < 1 ||
    lease.resourceKeys.length > 64 ||
    [...lease.resourceKeys].sort((left, right) =>
      left.localeCompare(right),
    ).some((value, index) => value !== lease.resourceKeys[index]) ||
    !Number.isSafeInteger(lease.acquiredAt) ||
    !Number.isSafeInteger(lease.expiresAt) ||
    lease.expiresAt <= lease.acquiredAt
  ) {
    throw new Error("Invalid action resource lease");
  }
}

function hashLeaseToken(
  transactionId: string,
  token: string,
): string {
  return createHash("sha256")
    .update(`${transactionId}\0${token}`)
    .digest("hex");
}

function safeHashEqual(left: string, right: string): boolean {
  if (
    !/^[a-f0-9]{64}$/.test(left) ||
    !/^[a-f0-9]{64}$/.test(right)
  ) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(left, "hex"),
    Buffer.from(right, "hex"),
  );
}

function assertId(value: string, field: string): void {
  if (!ID.test(value)) {
    throw new Error(`Invalid action ${field}`);
  }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
