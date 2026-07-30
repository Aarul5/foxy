import { createHash } from "crypto";
import { promises as fs } from "fs";
import * as path from "path";
import type {
  ActionDescriptor,
  ActionExecutionReceipt,
  ActionJsonSchema,
  ActionPolicySnapshot,
  ResolvedAction,
  VerifiedActionResult,
} from "../../contracts";
import {
  NodeFixedProcessRunner,
  type FixedProcessResult,
  type FixedProcessRunner,
} from "../../fixed-process-runner";
import {
  hashActionValue,
  normalizeActionResult,
} from "../../schema";

export const GIT_STATUS_ACTION_ID = "developer.git_status";
export const GIT_STATUS_ACTION_VERSION = "1";
export const GIT_STATUS_MAX_OUTPUT_BYTES = 256 * 1024;
export const GIT_STATUS_MAX_FILES = 200;
export const GIT_STATUS_MAX_RESULT_BYTES = 24 * 1024;

export interface GitStatusArguments extends Record<string, unknown> {
  workspaceRoot: string;
  includeUntracked?: boolean;
}

export interface GitStatusExecutionInput {
  workspaceRoot: string;
  workspaceId: string;
  includeUntracked: boolean;
  gitExecutablePath: string;
}

export interface GitStatusFile {
  path: string;
  kind: "tracked" | "renamed" | "unmerged" | "untracked";
  indexStatus: string;
  worktreeStatus: string;
}

export interface GitStatusResult {
  workspaceId: string;
  branch: {
    head: string;
    oid: string;
    upstream?: string;
    ahead?: number;
    behind?: number;
  };
  counts: {
    staged: number;
    modified: number;
    deleted: number;
    renamed: number;
    unmerged: number;
    untracked: number;
    total: number;
  };
  files: GitStatusFile[];
  truncated: boolean;
}

interface GitStatusReceiptOutput {
  process: {
    exitCode: number | null;
    termination: FixedProcessResult["termination"];
    outputBytes: number;
    errorCategory?: string;
  };
  result?: GitStatusResult;
  evidenceHash?: string;
}

export interface GitStatusFileSystem {
  realpath(value: string): Promise<string>;
  stat(value: string): Promise<{
    isDirectory(): boolean;
    isFile(): boolean;
  }>;
}

export interface GitStatusActionOptions {
  gitExecutablePath: string;
  runner?: FixedProcessRunner;
  fileSystem?: GitStatusFileSystem;
}

const INPUT_SCHEMA: ActionJsonSchema = {
  type: "object",
  required: ["workspaceRoot"],
  properties: {
    workspaceRoot: {
      type: "string",
      minLength: 1,
      maxLength: 1_024,
    },
    includeUntracked: { type: "boolean" },
  },
  additionalProperties: false,
};

const RESULT_SCHEMA: ActionJsonSchema = {
  type: "object",
  required: [
    "workspaceId",
    "branch",
    "counts",
    "files",
    "truncated",
  ],
  properties: {
    workspaceId: { type: "string", minLength: 64, maxLength: 64 },
    branch: {
      type: "object",
      required: ["head", "oid"],
      properties: {
        head: { type: "string", maxLength: 256 },
        oid: { type: "string", maxLength: 64 },
        upstream: { type: "string", maxLength: 512 },
        ahead: { type: "integer", minimum: 0 },
        behind: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    counts: {
      type: "object",
      required: [
        "staged",
        "modified",
        "deleted",
        "renamed",
        "unmerged",
        "untracked",
        "total",
      ],
      properties: {
        staged: { type: "integer", minimum: 0 },
        modified: { type: "integer", minimum: 0 },
        deleted: { type: "integer", minimum: 0 },
        renamed: { type: "integer", minimum: 0 },
        unmerged: { type: "integer", minimum: 0 },
        untracked: { type: "integer", minimum: 0 },
        total: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    files: {
      type: "array",
      maxItems: GIT_STATUS_MAX_FILES,
      items: {
        type: "object",
        required: [
          "path",
          "kind",
          "indexStatus",
          "worktreeStatus",
        ],
        properties: {
          path: { type: "string", minLength: 1, maxLength: 500 },
          kind: {
            type: "string",
            enum: ["tracked", "renamed", "unmerged", "untracked"],
          },
          indexStatus: { type: "string", minLength: 1, maxLength: 1 },
          worktreeStatus: {
            type: "string",
            minLength: 1,
            maxLength: 1,
          },
        },
        additionalProperties: false,
      },
    },
    truncated: { type: "boolean" },
  },
  additionalProperties: false,
};

export function createGitStatusAction(
  options: GitStatusActionOptions,
): ActionDescriptor<
  GitStatusArguments,
  GitStatusExecutionInput,
  GitStatusResult
> {
  validateOptions(options);
  const runner = options.runner ?? new NodeFixedProcessRunner();
  const fileSystem = options.fileSystem ?? fs;
  return {
    id: GIT_STATUS_ACTION_ID,
    version: GIT_STATUS_ACTION_VERSION,
    inputSchema: INPUT_SCHEMA,
    resultSchema: RESULT_SCHEMA,
    risk: "local_read",
    sideEffect: "none",
    requiredCapabilities: ["developer.git.read"],
    timeoutMs: 8_000,
    cancellation: "before_commit",
    idempotency: "supported",
    resolve: async (input, context) =>
      resolveGitStatus(
        input,
        context.policySnapshot,
        options.gitExecutablePath,
        fileSystem,
      ),
    preview: (resolved) => ({
      title: "Inspect Git status",
      summary:
        "Read branch and working-tree status without changing repository files.",
      fields: [
        {
          label: "Workspace",
          value: resolved.executionInput.workspaceRoot,
          requiredForVoiceApproval: true,
        },
        {
          label: "Operation",
          value: "git status (read-only)",
          requiredForVoiceApproval: true,
        },
      ],
    }),
    execute: async (resolved, runtime) => {
      const input = resolved.executionInput;
      const processResult = await runner.run({
        executablePath: input.gitExecutablePath,
        arguments: gitStatusArguments(
          input.workspaceRoot,
          input.includeUntracked,
        ),
        cwd: input.workspaceRoot,
        timeoutMs: Math.max(
          100,
          Math.min(
            8_000,
            runtime.deadlineAt - Date.now(),
          ),
        ),
        maxOutputBytes: GIT_STATUS_MAX_OUTPUT_BYTES,
        signal: runtime.signal,
        environment: {
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          LC_ALL: "C",
        },
      });
      return executionReceipt(
        input,
        processResult,
        runtime.idempotencyKey,
        runtime.markCommitObserved,
      );
    },
    verify: async (receipt) =>
      verifyGitStatusReceipt(receipt),
  };
}

async function resolveGitStatus(
  input: GitStatusArguments,
  policy: ActionPolicySnapshot,
  gitExecutablePath: string,
  fileSystem: GitStatusFileSystem,
): Promise<ResolvedAction<GitStatusExecutionInput>> {
  const workspaceRoot = await fileSystem.realpath(
    input.workspaceRoot,
  );
  const trustedRoots: string[] = [];
  for (const trusted of policy.trustedWorkspaceRoots) {
    try {
      trustedRoots.push(await fileSystem.realpath(trusted));
    } catch {
      // A stale/nonexistent policy root is not authority.
    }
  }
  if (
    !trustedRoots.some(
      (trusted) =>
        canonicalPath(trusted) === canonicalPath(workspaceRoot),
    )
  ) {
    throw new Error(
      "Workspace is not the exact policy-trusted root",
    );
  }
  const workspaceStat = await fileSystem.stat(workspaceRoot);
  if (!workspaceStat.isDirectory()) {
    throw new Error("Trusted workspace is not a directory");
  }
  const gitMetadata = await fileSystem.stat(
    path.join(workspaceRoot, ".git"),
  );
  if (
    !gitMetadata.isDirectory() &&
    !gitMetadata.isFile()
  ) {
    throw new Error("Trusted workspace is not a Git repository");
  }
  const executionInput = {
    workspaceRoot,
    workspaceId: hashActionValue(canonicalPath(workspaceRoot)),
    includeUntracked: input.includeUntracked !== false,
    gitExecutablePath,
  };
  return {
    executionInput,
    resources: [
      {
        key: executionInput.workspaceId,
        kind: "workspace",
        displayRef: workspaceRoot,
      },
    ],
    resolutionSummary: "Resolved exact trusted Git workspace",
  };
}

export function gitStatusArguments(
  workspaceRoot: string,
  includeUntracked: boolean,
): string[] {
  if (
    typeof workspaceRoot !== "string" ||
    !path.isAbsolute(workspaceRoot)
  ) {
    throw new Error("Git status workspace must be absolute");
  }
  return [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-C",
    workspaceRoot,
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
    includeUntracked
      ? "--untracked-files=normal"
      : "--untracked-files=no",
  ];
}

export function parseGitStatusPorcelainV2(
  value: string,
  workspaceId: string,
): GitStatusResult {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value, "utf8") >
      GIT_STATUS_MAX_OUTPUT_BYTES ||
    !/^[a-f0-9]{64}$/.test(workspaceId)
  ) {
    throw new Error("Invalid Git status output");
  }
  const branch: GitStatusResult["branch"] = {
    head: "unknown",
    oid: "unknown",
  };
  let body = value;
  while (body.startsWith("# ")) {
    const end = body.indexOf("\n");
    if (end < 0) break;
    parseBranchHeader(body.slice(0, end), branch);
    body = body.slice(end + 1);
  }
  const records = body.split("\0");
  const files: GitStatusFile[] = [];
  const counts = {
    staged: 0,
    modified: 0,
    deleted: 0,
    renamed: 0,
    unmerged: 0,
    untracked: 0,
    total: 0,
  };
  let totalRecords = 0;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record) continue;
    if (record.startsWith("# ")) {
      for (const header of record.split("\n")) {
        if (header.startsWith("# ")) {
          parseBranchHeader(header, branch);
        }
      }
      continue;
    }
    let file: GitStatusFile;
    if (record.startsWith("? ")) {
      file = {
        path: safeRelativePath(record.slice(2)),
        kind: "untracked",
        indexStatus: "?",
        worktreeStatus: "?",
      };
      counts.untracked += 1;
    } else if (record.startsWith("1 ")) {
      const parsed = takeFields(record, 8);
      file = trackedFile(parsed.fields[1], parsed.rest, "tracked");
    } else if (record.startsWith("2 ")) {
      const parsed = takeFields(record, 9);
      file = trackedFile(parsed.fields[1], parsed.rest, "renamed");
      counts.renamed += 1;
      const originalPath = records[index + 1];
      if (!originalPath) {
        throw new Error(
          "Renamed Git status record lacks original path",
        );
      }
      safeRelativePath(originalPath);
      index += 1; // porcelain -z emits the original path as the next record
    } else if (record.startsWith("u ")) {
      const parsed = takeFields(record, 10);
      file = trackedFile(parsed.fields[1], parsed.rest, "unmerged");
      counts.unmerged += 1;
    } else {
      throw new Error("Unsupported Git porcelain-v2 record");
    }
    totalRecords += 1;
    if (file.kind !== "untracked") {
      if (file.indexStatus !== ".") counts.staged += 1;
      if (file.worktreeStatus !== ".") counts.modified += 1;
      if (
        file.indexStatus === "D" ||
        file.worktreeStatus === "D"
      ) {
        counts.deleted += 1;
      }
    }
    if (files.length < GIT_STATUS_MAX_FILES) files.push(file);
  }
  counts.total = totalRecords;
  const result: GitStatusResult = {
    workspaceId,
    branch,
    counts,
    files,
    truncated: totalRecords > files.length,
  };
  while (
    result.files.length > 0 &&
    Buffer.byteLength(JSON.stringify(result), "utf8") >
      GIT_STATUS_MAX_RESULT_BYTES
  ) {
    result.files.pop();
    result.truncated = true;
  }
  if (
    Buffer.byteLength(JSON.stringify(result), "utf8") >
    GIT_STATUS_MAX_RESULT_BYTES
  ) {
    throw new Error("Git status result metadata is too large");
  }
  return normalizeActionResult(
    result,
    RESULT_SCHEMA,
  ) as GitStatusResult;
}

async function executionReceipt(
  input: GitStatusExecutionInput,
  processResult: FixedProcessResult,
  idempotencyKey: string,
  markCommitObserved: (evidenceRef?: string) => Promise<void>,
): Promise<ActionExecutionReceipt> {
  const output: GitStatusReceiptOutput = {
    process: {
      exitCode: processResult.exitCode,
      termination: processResult.termination,
      outputBytes: processResult.outputBytes,
      ...(processResult.errorCategory
        ? { errorCategory: processResult.errorCategory }
        : {}),
    },
  };
  let commitObserved = false;
  let evidenceRef: string | undefined;
  if (
    processResult.termination === "exit" &&
    processResult.exitCode === 0
  ) {
    output.result = parseGitStatusPorcelainV2(
      processResult.stdout,
      input.workspaceId,
    );
    output.evidenceHash = createHash("sha256")
      .update(processResult.stdout)
      .digest("hex");
    evidenceRef = `git-status-${output.evidenceHash}`;
    await markCommitObserved(evidenceRef);
    commitObserved = true;
  }
  return {
    receiptId: `receipt-${hashActionValue({
      idempotencyKey,
      output,
    }).slice(0, 32)}`,
    idempotencyKey,
    commitObserved,
    ...(commitObserved
      ? { committedAt: processResult.finishedAt }
      : {}),
    ...(evidenceRef ? { evidenceRef } : {}),
    output,
  };
}

export async function verifyGitStatusReceipt(
  receipt: ActionExecutionReceipt,
): Promise<VerifiedActionResult<GitStatusResult>> {
  if (
    !receipt ||
    !receipt.output ||
    typeof receipt.output !== "object"
  ) {
    return {
      status: "unknown",
      outcomeCategory: "missing_execution_receipt",
      reconciliationRequired: true,
    };
  }
  const output = receipt.output as GitStatusReceiptOutput;
  if (
    !output.process ||
    output.process.termination !== "exit" ||
    output.process.exitCode !== 0
  ) {
    return {
      status: "failed_final",
      outcomeCategory:
        output.process?.termination === "output_limit"
          ? "git_status_output_limit"
          : output.process?.termination === "timeout"
            ? "git_status_timeout"
            : "git_status_process_failed",
      safeMessage: "Git status could not be read safely.",
    };
  }
  if (!receipt.commitObserved || !output.result) {
    return {
      status: "unknown",
      outcomeCategory: "git_status_receipt_incomplete",
      reconciliationRequired: true,
    };
  }
  try {
    const result = normalizeActionResult(
      output.result,
      RESULT_SCHEMA,
    ) as GitStatusResult;
    return {
      status: "verified",
      result,
      outcomeCategory: "git_status_verified",
    };
  } catch {
    return {
      status: "failed_final",
      outcomeCategory: "git_status_result_invalid",
      safeMessage: "Git returned an invalid bounded status result.",
    };
  }
}

function parseBranchHeader(
  record: string,
  branch: GitStatusResult["branch"],
): void {
  if (record.startsWith("# branch.oid ")) {
    branch.oid = record.slice("# branch.oid ".length).trim();
  } else if (record.startsWith("# branch.head ")) {
    branch.head = record.slice("# branch.head ".length).trim();
  } else if (record.startsWith("# branch.upstream ")) {
    branch.upstream = record
      .slice("# branch.upstream ".length)
      .trim();
  } else if (record.startsWith("# branch.ab ")) {
    const match = /^# branch\.ab \+(\d+) -(\d+)$/u.exec(record);
    if (match) {
      branch.ahead = Number(match[1]);
      branch.behind = Number(match[2]);
    }
  }
}

function trackedFile(
  xy: string,
  filePath: string,
  kind: GitStatusFile["kind"],
): GitStatusFile {
  if (!/^[.MTADRCU?!]{2}$/u.test(xy)) {
    throw new Error("Invalid Git status XY code");
  }
  return {
    path: safeRelativePath(filePath),
    kind,
    indexStatus: xy[0],
    worktreeStatus: xy[1],
  };
}

function takeFields(
  record: string,
  count: number,
): { fields: string[]; rest: string } {
  const fields: string[] = [];
  let cursor = 0;
  for (let index = 0; index < count; index += 1) {
    const space = record.indexOf(" ", cursor);
    if (space < 0) {
      throw new Error("Truncated Git porcelain-v2 record");
    }
    fields.push(record.slice(cursor, space));
    cursor = space + 1;
  }
  const rest = record.slice(cursor);
  if (!rest) throw new Error("Git status record lacks path");
  return { fields, rest };
}

function safeRelativePath(value: string): string {
  const normalized = value
    .normalize("NFC")
    .replace(/\\/g, "/")
    .replace(/[\u0000-\u001f\u007f]/gu, "?")
    .slice(0, 500);
  if (
    !normalized ||
    path.posix.isAbsolute(normalized) ||
    /^[A-Za-z]:\//u.test(normalized) ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.split("/").includes("..")
  ) {
    throw new Error("Git status path escaped workspace");
  }
  return normalized;
}

function canonicalPath(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32"
    ? normalized.toLocaleLowerCase("en-US")
    : normalized;
}

function validateOptions(options: GitStatusActionOptions): void {
  if (
    !options ||
    typeof options.gitExecutablePath !== "string" ||
    !path.isAbsolute(options.gitExecutablePath) ||
    !/^git(?:\.exe)?$/iu.test(
      path.basename(options.gitExecutablePath),
    ) ||
    (options.runner !== undefined &&
      typeof options.runner.run !== "function") ||
    (options.fileSystem !== undefined &&
      (typeof options.fileSystem.realpath !== "function" ||
        typeof options.fileSystem.stat !== "function"))
  ) {
    throw new Error("Invalid fixed Git status action options");
  }
}
