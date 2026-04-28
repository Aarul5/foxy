import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import type { UsageEntry, FileReadState } from "./types";

// ─── Constants ────────────────────────────────────────────────────────────────

const LIMIT_MSG_RE = /Claude AI usage limit reached\|(\d+)/;

// ─── Path discovery ───────────────────────────────────────────────────────────

/** Resolve the Claude data directories, mirroring ccusage precedence rules. */
export async function getClaudePaths(): Promise<string[]> {
  const envVal = process.env.CLAUDE_CONFIG_DIR;
  const candidates: string[] = envVal
    ? envVal.split(",").map((s) => s.trim())
    : [
        path.join(
          process.env.APPDATA ||
            path.join(
              process.env.USERPROFILE || process.env.HOME || "",
              "AppData",
              "Roaming",
            ),
          "Claude",
        ),
        path.join(process.env.USERPROFILE || process.env.HOME || "", ".claude"),
      ];

  const valid: string[] = [];
  for (const candidate of candidates) {
    const projectsDir = path.join(candidate, "projects");
    try {
      await fs.promises.stat(projectsDir);
      if (!valid.includes(candidate)) valid.push(candidate);
    } catch {
      // directory doesn't exist — skip
    }
  }
  return valid;
}

// ─── File discovery ───────────────────────────────────────────────────────────

interface DiscoveredFile {
  filePath: string;
  projectKey: string; // directory name immediately under projects/
  sessionKey: string; // parent folder of the JSONL file
  earliestTimestamp: number;
}

/**
 * Find all *.jsonl files under <claudePath>/projects/.
 *
 * Claude Code's actual on-disk layout:
 *   ~/.claude/projects/<projectKey>/<sessionUUID>.jsonl
 *
 * JSONL files live directly inside the project directory — there is no
 * intermediate "session" subdirectory level.
 */
async function discoverFiles(claudePath: string): Promise<DiscoveredFile[]> {
  const projectsRoot = path.join(claudePath, "projects");
  const discovered: DiscoveredFile[] = [];

  let projectDirNames: string[];
  try {
    projectDirNames = await fs.promises.readdir(projectsRoot);
  } catch {
    return [];
  }

  for (const projectDirName of projectDirNames) {
    const projectDir = path.join(projectsRoot, projectDirName);
    const projectKey = projectDirName;

    // Skip non-directories
    try {
      const st = await fs.promises.stat(projectDir);
      if (!st.isDirectory()) continue;
    } catch {
      continue;
    }

    // JSONL files sit directly inside the project directory
    let items: string[];
    try {
      items = await fs.promises.readdir(projectDir);
    } catch {
      continue;
    }

    for (const item of items) {
      if (!item.endsWith(".jsonl")) continue;

      const filePath = path.join(projectDir, item);
      // sessionKey = UUID filename without the .jsonl extension
      const sessionKey = item.slice(0, -6);
      const earliestTimestamp = await getEarliestTimestamp(filePath);
      discovered.push({ filePath, projectKey, sessionKey, earliestTimestamp });
    }
  }

  // Sort by earliest timestamp so dedup gives precedence to older files
  discovered.sort((a, b) => a.earliestTimestamp - b.earliestTimestamp);
  return discovered;
}

/** Stream a file to find its earliest valid ISO timestamp (for sort ordering). */
async function getEarliestTimestamp(filePath: string): Promise<number> {
  return new Promise((resolve) => {
    let found = false;
    let stream: fs.ReadStream | null = null;
    let rl: readline.Interface | null = null;

    const cleanup = () => {
      try {
        rl?.close();
        stream?.destroy();
      } catch {}
    };

    try {
      stream = fs.createReadStream(filePath, { encoding: "utf-8" });
      rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

      rl.on("line", (line) => {
        if (found) return;
        try {
          const obj = JSON.parse(line);
          if (typeof obj?.timestamp === "string") {
            const ms = new Date(obj.timestamp).getTime();
            if (!isNaN(ms)) {
              found = true;
              cleanup();
              resolve(ms);
            }
          }
        } catch {}
      });

      rl.on("close", () => {
        if (!found) resolve(Date.now());
      });

      stream.on("error", () => resolve(Date.now()));
    } catch {
      resolve(Date.now());
    }
  });
}

// ─── Schema validation ────────────────────────────────────────────────────────

function parseRawEntry(
  raw: unknown,
  projectKey: string,
  sessionKey: string,
  filePath: string,
): UsageEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  const timestamp =
    typeof obj.timestamp === "string"
      ? new Date(obj.timestamp).getTime()
      : null;
  if (!timestamp || isNaN(timestamp)) return null;

  const msg = obj.message as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") return null;

  const usage = msg.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return null;

  const inputTokens =
    typeof usage.input_tokens === "number" ? usage.input_tokens : null;
  const outputTokens =
    typeof usage.output_tokens === "number" ? usage.output_tokens : null;
  if (inputTokens === null || outputTokens === null) return null;

  const cacheCreationTokens =
    typeof usage.cache_creation_input_tokens === "number"
      ? usage.cache_creation_input_tokens
      : 0;
  const cacheReadTokens =
    typeof usage.cache_read_input_tokens === "number"
      ? usage.cache_read_input_tokens
      : 0;

  const speed =
    usage.speed === "fast"
      ? "fast"
      : usage.speed === "standard"
        ? "standard"
        : undefined;
  const model = typeof msg.model === "string" ? msg.model : null;

  // Extract tool_use names from content[]
  const toolCalls: string[] = [];
  if (Array.isArray(msg.content)) {
    for (const block of msg.content as unknown[]) {
      if (
        block &&
        typeof block === "object" &&
        (block as Record<string, unknown>).type === "tool_use" &&
        typeof (block as Record<string, unknown>).name === "string"
      ) {
        toolCalls.push((block as Record<string, unknown>).name as string);
      }
    }
  }

  // Usage-limit-reached parsing
  let usageLimitText = false;
  if (obj.isApiErrorMessage === true && Array.isArray(msg.content)) {
    for (const block of msg.content as unknown[]) {
      if (
        block &&
        typeof block === "object" &&
        typeof (block as Record<string, unknown>).text === "string"
      ) {
        if (
          LIMIT_MSG_RE.test((block as Record<string, unknown>).text as string)
        ) {
          usageLimitText = true;
          break;
        }
      }
    }
  }

  const messageId =
    typeof (msg as Record<string, unknown>).id === "string"
      ? ((msg as Record<string, unknown>).id as string)
      : null;
  const requestId = typeof obj.requestId === "string" ? obj.requestId : null;
  const dedupHash = messageId && requestId ? `${messageId}:${requestId}` : null;

  return {
    timestamp,
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    model,
    costUSD: typeof obj.costUSD === "number" ? obj.costUSD : 0,
    speed,
    isApiErrorMessage: obj.isApiErrorMessage === true || usageLimitText,
    toolCalls,
    _dedupHash: dedupHash,
    _projectKey: projectKey,
    _sessionKey: sessionKey,
    _filePath: filePath,
  };
}

/** Extract the usage-limit reset timestamp from an isApiErrorMessage entry. */
export function extractLimitResetTime(entry: UsageEntry): number | null {
  if (!entry.isApiErrorMessage) return null;
  // The raw entry's content is already consumed — we check via the flag.
  // Re-read is not needed: the isApiErrorMessage flag is set in parseRawEntry
  // only when the text matches LIMIT_MSG_RE. We need to re-check the raw line
  // here for the actual timestamp. This is handled in loadAll/loadIncremental
  // by passing raw content through separately.
  return null; // handled in loadAll via _limitResetTime below
}

// ─── Loading ──────────────────────────────────────────────────────────────────

/** Extended entry with optional limit-reset timestamp (internal, stripped before export). */
interface RawUsageEntry extends UsageEntry {
  _limitResetTime?: number;
}

function parseLineWithLimitReset(
  line: string,
  projectKey: string,
  sessionKey: string,
  filePath: string,
  seen: Set<string>,
): RawUsageEntry | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }

  const entry = parseRawEntry(
    obj,
    projectKey,
    sessionKey,
    filePath,
  ) as RawUsageEntry | null;
  if (!entry) return null;

  // Dedup
  if (entry._dedupHash) {
    if (seen.has(entry._dedupHash)) return null;
    seen.add(entry._dedupHash);
  }

  // Mine limit-reset time from raw content
  const msg = (obj as Record<string, unknown>).message as
    | Record<string, unknown>
    | undefined;
  if (entry.isApiErrorMessage && Array.isArray(msg?.content)) {
    for (const block of msg!.content as unknown[]) {
      if (block && typeof block === "object") {
        const text = (block as Record<string, unknown>).text;
        if (typeof text === "string") {
          const m = text.match(LIMIT_MSG_RE);
          if (m) {
            entry._limitResetTime = parseInt(m[1], 10) * 1000;
            break;
          }
        }
      }
    }
  }

  return entry;
}

/** Read new bytes from a file starting at byteOffset, yielding parsed lines. */
async function readNewLines(
  state: FileReadState,
  projectKey: string,
  sessionKey: string,
  seen: Set<string>,
  onEntry: (entry: RawUsageEntry) => void,
): Promise<number> {
  return new Promise((resolve) => {
    let newOffset = state.byteOffset;
    let stream: fs.ReadStream | null = null;
    let rl: readline.Interface | null = null;

    try {
      const stat = fs.statSync(state.path);
      if (stat.size <= state.byteOffset) {
        resolve(state.byteOffset);
        return;
      }

      stream = fs.createReadStream(state.path, {
        start: state.byteOffset,
        encoding: "utf-8",
      });
      rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

      rl.on("line", (line) => {
        const lineBytes = Buffer.byteLength(line, "utf-8") + 1; // +1 for \n
        newOffset += lineBytes;

        const trimmed = line.trim();
        if (!trimmed) return;

        const entry = parseLineWithLimitReset(
          trimmed,
          projectKey,
          sessionKey,
          state.path,
          seen,
        );
        if (entry) onEntry(entry);
      });

      rl.on("close", () => resolve(newOffset));
      stream.on("error", () => resolve(state.byteOffset));
    } catch {
      resolve(state.byteOffset);
    }
  });
}

// ─── Public API ───────────────────────────────────────────────────────────────

export interface LoadResult {
  entries: UsageEntry[];
  fileStates: Map<string, FileReadState>;
  limitResetTime: number | null; // from isApiErrorMessage rows
}

/** Cold-start: load all entries from scratch, build file states map. */
export async function loadAll(claudePaths: string[]): Promise<LoadResult> {
  const seen = new Set<string>();
  const entries: UsageEntry[] = [];
  const fileStates = new Map<string, FileReadState>();
  let limitResetTime: number | null = null;

  for (const claudePath of claudePaths) {
    const files = await discoverFiles(claudePath);

    for (const file of files) {
      const state: FileReadState = {
        path: file.filePath,
        byteOffset: 0,
        earliestTimestamp: file.earliestTimestamp,
      };

      const newOffset = await readNewLines(
        state,
        file.projectKey,
        file.sessionKey,
        seen,
        (entry) => {
          if (entry._limitResetTime) {
            limitResetTime = Math.max(
              limitResetTime ?? 0,
              entry._limitResetTime,
            );
          }
          const { _limitResetTime: _, ...clean } = entry as RawUsageEntry & {
            _limitResetTime?: number;
          };
          entries.push(clean);
        },
      );

      fileStates.set(file.filePath, {
        ...state,
        byteOffset: newOffset,
      });
    }
  }

  return { entries, fileStates, limitResetTime };
}

/** Incremental: only read bytes appended since last load. Picks up new files too. */
export async function loadIncremental(
  claudePaths: string[],
  fileStates: Map<string, FileReadState>,
  seen: Set<string>,
): Promise<{ newEntries: UsageEntry[]; limitResetTime: number | null }> {
  const newEntries: UsageEntry[] = [];
  let limitResetTime: number | null = null;

  for (const claudePath of claudePaths) {
    const files = await discoverFiles(claudePath);

    for (const file of files) {
      let state = fileStates.get(file.filePath);
      if (!state) {
        // New file appeared since last load
        state = {
          path: file.filePath,
          byteOffset: 0,
          earliestTimestamp: file.earliestTimestamp,
        };
      }

      const newOffset = await readNewLines(
        state,
        file.projectKey,
        file.sessionKey,
        seen,
        (entry) => {
          if (entry._limitResetTime) {
            limitResetTime = Math.max(
              limitResetTime ?? 0,
              entry._limitResetTime,
            );
          }
          const { _limitResetTime: _, ...clean } = entry as RawUsageEntry & {
            _limitResetTime?: number;
          };
          newEntries.push(clean);
        },
      );

      fileStates.set(file.filePath, { ...state, byteOffset: newOffset });
    }
  }

  return { newEntries, limitResetTime };
}
