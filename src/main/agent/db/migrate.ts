// Foxy Agent — versioned migration runner.
//
// Applies pending migrations in a single transaction each, recording every
// applied version in schema_migrations. Re-running is a no-op once current.
// Enables WAL (single-writer desktop agent) and foreign-key enforcement.

import type Database from "better-sqlite3";
import { MIGRATIONS, Migration } from "./migrations";

export interface MigrationResult {
  /** Schema version before this run. */
  from: number;
  /** Schema version after this run. */
  to: number;
  /** Versions applied during this run (empty if already up to date). */
  applied: number[];
}

/**
 * Bring the database schema up to the latest version.
 * Idempotent: only migrations with version > current are applied.
 */
export function runMigrations(db: Database.Database): MigrationResult {
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  );`);

  const row = db
    .prepare("SELECT MAX(version) AS v FROM schema_migrations")
    .get() as { v: number | null };
  const from = row.v ?? 0;

  const pending: Migration[] = MIGRATIONS.filter((m) => m.version > from).sort(
    (a, b) => a.version - b.version,
  );

  const record = db.prepare(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
  );
  const applied: number[] = [];

  for (const m of pending) {
    const apply = db.transaction(() => {
      db.exec(m.up);
      record.run(m.version, m.name, Date.now());
    });
    apply();
    applied.push(m.version);
  }

  const to = applied.length ? applied[applied.length - 1] : from;
  return { from, to, applied };
}
