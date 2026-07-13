import * as fs from "fs";
import * as path from "path";

// The owner's editable brain rules (FOXY-RULES.md): seeded once, NEVER
// overwritten by app updates, read fresh on every turn so edits apply from
// the next question without a restart.

/** Create the rules file with seed content if (and only if) it's missing. */
export function ensureRulesFile(filePath: string, seed: string): void {
  if (fs.existsSync(filePath)) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, seed, "utf-8");
}

/** Current rules content; empty string when unreadable (never throws). */
export function readRules(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch {
    return "";
  }
}
