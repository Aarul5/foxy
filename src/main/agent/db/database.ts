// Foxy Agent — database opener.
//
// IMPORTANT: this module has NO side effects on import. No connection is
// opened, no file is created, until openAgentDb() is explicitly called with
// a path. This keeps the agent's datastore fully decoupled from Foxy's
// existing runtime — importing it cannot affect any current feature.
//
// The Electron wiring (computing the userData path and opening the DB) lives
// elsewhere and is added only when the agent loop is switched on.

import Database from "better-sqlite3";
import * as path from "path";
import * as fs from "fs";
import { runMigrations, MigrationResult } from "./migrate";

/** Default filename for the agent datastore (kept separate from Foxy's JSON files). */
export const AGENT_DB_FILENAME = "foxy-agent.db";

export interface OpenResult {
  db: Database.Database;
  migration: MigrationResult;
}

/**
 * Open (creating if needed) the agent SQLite database at the given absolute
 * path, ensure its parent directory exists, and run any pending migrations.
 * Returns the live connection plus what the migration run did.
 */
export function openAgentDb(dbPath: string): OpenResult {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new Database(dbPath);
  const migration = runMigrations(db);
  return { db, migration };
}
