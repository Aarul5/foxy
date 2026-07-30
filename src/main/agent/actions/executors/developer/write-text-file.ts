import { createHash } from "crypto";
import { promises as fs } from "fs";
import * as path from "path";
import type {
  ActionCompensationResult,
  ActionDescriptor,
  ActionExecutionReceipt,
  ActionJsonSchema,
  ActionPolicySnapshot,
  ResolvedAction,
  VerifiedActionResult,
} from "../../contracts";
import {
  WRITE_TEXT_FILE_MAX_BYTES,
  type ExecutorHostResponse,
  type FileWriteEvidence,
  type FileWriteExecutor,
} from "../../executor-host-contracts";
import {
  normalizeRelativeFilePath,
} from "../../executor-host-operations";
import {
  hashActionValue,
  normalizeActionResult,
} from "../../schema";

export const WRITE_TEXT_FILE_ACTION_ID =
  "developer.write_text_file";
export const WRITE_TEXT_FILE_ACTION_VERSION = "1";

export interface WriteTextFileArguments
  extends Record<string, unknown> {
  workspaceRoot: string;
  relativePath: string;
  content: string;
  expectedSha256: string;
}

export interface WriteTextFileExecutionInput {
  workspaceRoot: string;
  workspaceId: string;
  fileId: string;
  relativePath: string;
  content: string;
  expectedSha256: string;
  currentSha256: string;
  byteLength: number;
}

export interface WriteTextFileResult {
  workspaceId: string;
  fileId: string;
  relativePath: string;
  previousSha256: string;
  currentSha256: string;
  byteLength: number;
}

interface WriteTextFileReceiptOutput {
  host: ExecutorHostResponse;
}

export interface WriteTextFileSystem {
  realpath(value: string): Promise<string>;
  lstat(value: string): Promise<{
    size: number;
    isFile(): boolean;
    isSymbolicLink(): boolean;
  }>;
  readFile(value: string): Promise<Buffer>;
}

export interface WriteTextFileActionOptions {
  executor: FileWriteExecutor;
  fileSystem?: WriteTextFileSystem;
}

const INPUT_SCHEMA: ActionJsonSchema = {
  type: "object",
  required: [
    "workspaceRoot",
    "relativePath",
    "content",
    "expectedSha256",
  ],
  properties: {
    workspaceRoot: {
      type: "string",
      minLength: 1,
      maxLength: 1_024,
    },
    relativePath: {
      type: "string",
      minLength: 1,
      maxLength: 500,
    },
    content: {
      type: "string",
      maxLength: WRITE_TEXT_FILE_MAX_BYTES,
    },
    expectedSha256: {
      type: "string",
      minLength: 6,
      maxLength: 64,
    },
  },
  additionalProperties: false,
};

const RESULT_SCHEMA: ActionJsonSchema = {
  type: "object",
  required: [
    "workspaceId",
    "fileId",
    "relativePath",
    "previousSha256",
    "currentSha256",
    "byteLength",
  ],
  properties: {
    workspaceId: {
      type: "string",
      minLength: 64,
      maxLength: 64,
    },
    fileId: {
      type: "string",
      minLength: 64,
      maxLength: 64,
    },
    relativePath: {
      type: "string",
      minLength: 1,
      maxLength: 500,
    },
    previousSha256: {
      type: "string",
      minLength: 6,
      maxLength: 64,
    },
    currentSha256: {
      type: "string",
      minLength: 64,
      maxLength: 64,
    },
    byteLength: {
      type: "integer",
      minimum: 0,
      maximum: WRITE_TEXT_FILE_MAX_BYTES,
    },
  },
  additionalProperties: false,
};

export function createWriteTextFileAction(
  options: WriteTextFileActionOptions,
): ActionDescriptor<
  WriteTextFileArguments,
  WriteTextFileExecutionInput,
  WriteTextFileResult
> {
  validateOptions(options);
  const fileSystem = options.fileSystem ?? fs;
  const descriptor: ActionDescriptor<
    WriteTextFileArguments,
    WriteTextFileExecutionInput,
    WriteTextFileResult
  > = {
    id: WRITE_TEXT_FILE_ACTION_ID,
    version: WRITE_TEXT_FILE_ACTION_VERSION,
    inputSchema: INPUT_SCHEMA,
    resultSchema: RESULT_SCHEMA,
    risk: "reversible_write",
    sideEffect: "reversible",
    requiredCapabilities: ["developer.file.write"],
    timeoutMs: 15_000,
    cancellation: "before_commit",
    idempotency: "required",
    resolve: async (input, context) =>
      resolveWriteTextFile(
        input,
        context.policySnapshot,
        fileSystem,
      ),
    preview: (resolved) => ({
      title: "Write project text file",
      summary:
        "Atomically write one exact file with a preimage check and private rollback backup.",
      fields: [
        {
          label: "Workspace",
          value: resolved.executionInput.workspaceRoot,
          requiredForVoiceApproval: true,
        },
        {
          label: "File",
          value: resolved.executionInput.relativePath,
          requiredForVoiceApproval: true,
        },
        {
          label: "Change",
          value:
            resolved.executionInput.expectedSha256 ===
            "absent"
              ? `create ${resolved.executionInput.byteLength} UTF-8 bytes`
              : `replace ${resolved.executionInput.byteLength} UTF-8 bytes`,
          requiredForVoiceApproval: true,
        },
        {
          label: "Expected state",
          value:
            resolved.executionInput.expectedSha256 ===
            "absent"
              ? "file must not exist"
              : `SHA-256 ${resolved.executionInput.expectedSha256.slice(
                  0,
                  12,
                )}…`,
          requiredForVoiceApproval: true,
        },
      ],
    }),
    execute: async (resolved, runtime) => {
      const input = resolved.executionInput;
      const host = await options.executor.execute(
        {
          ...input,
          idempotencyKey: runtime.idempotencyKey,
        },
        runtime.signal,
        runtime.deadlineAt,
      );
      if (host.status === "ok") {
        await runtime.markCommitObserved(
          `file-write-${host.result.operationId}`,
        );
      }
      return receiptFromHost(
        runtime.idempotencyKey,
        host,
      );
    },
    verify: async (receipt) =>
      verifyWriteTextFileReceipt(
        receipt,
        options.executor,
        RESULT_SCHEMA,
      ),
    reconcile: async (receipt) =>
      verifyWriteTextFileReceipt(
        receipt,
        options.executor,
        RESULT_SCHEMA,
      ),
    compensate: async (
      receipt,
      runtime,
    ): Promise<ActionCompensationResult> => {
      const evidence = successfulEvidence(receipt);
      if (!evidence) {
        return {
          status: "unknown",
          outcomeCategory:
            "file_write_compensation_receipt_invalid",
          reconciliationRequired: true,
        };
      }
      const response = await options.executor.compensate(
        {
          evidence,
          idempotencyKey: runtime.idempotencyKey,
        },
        runtime.signal,
        runtime.deadlineAt,
      );
      if (response.status === "ok") {
        return {
          status: "compensated",
          outcomeCategory: response.category,
          evidenceRef: `file-write-undo-${response.result.operationId}`,
        };
      }
      if (response.status === "failed_final") {
        return {
          status: "failed_final",
          outcomeCategory: response.category,
          safeMessage:
            "The file could not be restored safely.",
        };
      }
      return {
        status: "unknown",
        outcomeCategory: response.category,
        reconciliationRequired: true,
      };
    },
  };
  return descriptor;
}

async function resolveWriteTextFile(
  input: WriteTextFileArguments,
  policy: ActionPolicySnapshot,
  fileSystem: WriteTextFileSystem,
): Promise<ResolvedAction<WriteTextFileExecutionInput>> {
  const workspaceRoot = await fileSystem.realpath(
    input.workspaceRoot,
  );
  const trustedRoots: string[] = [];
  for (const trusted of policy.trustedWorkspaceRoots) {
    try {
      trustedRoots.push(
        await fileSystem.realpath(trusted),
      );
    } catch {
      // A stale/nonexistent policy root is not authority.
    }
  }
  if (
    !trustedRoots.some(
      (trusted) =>
        canonicalPath(trusted) ===
        canonicalPath(workspaceRoot),
    )
  ) {
    throw new Error(
      "Workspace is not the exact policy-trusted root",
    );
  }
  const relativePath = normalizeRelativeFilePath(
    input.relativePath,
  );
  const lexicalTarget = path.join(
    workspaceRoot,
    ...relativePath.split("/"),
  );
  const parent = await fileSystem.realpath(
    path.dirname(lexicalTarget),
  );
  if (!isWithin(workspaceRoot, parent)) {
    throw new Error(
      "File parent escaped the trusted workspace",
    );
  }
  const absoluteTarget = path.join(
    parent,
    path.basename(lexicalTarget),
  );
  let previousSha256 = "absent";
  try {
    const stat = await fileSystem.lstat(absoluteTarget);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > 256 * 1024
    ) {
      throw new Error(
        "Target must be a bounded regular file",
      );
    }
    const previous = await fileSystem.readFile(
      absoluteTarget,
    );
    if (previous.byteLength > 256 * 1024) {
      throw new Error("Target preimage is too large");
    }
    previousSha256 = sha256(previous);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  if (
    !(
      input.expectedSha256 === "absent" ||
      /^[a-f0-9]{64}$/.test(input.expectedSha256)
    ) ||
    input.expectedSha256 !== previousSha256
  ) {
    throw new Error(
      "File preimage does not match the explicit expectation",
    );
  }
  const byteLength = Buffer.byteLength(
    input.content,
    "utf8",
  );
  if (byteLength > WRITE_TEXT_FILE_MAX_BYTES) {
    throw new Error("File content exceeds the write limit");
  }
  const workspaceId = hashActionValue(
    canonicalPath(workspaceRoot),
  );
  const fileId = hashActionValue({
    workspaceId,
    relativePath,
  });
  const executionInput: WriteTextFileExecutionInput = {
    workspaceRoot,
    workspaceId,
    fileId,
    relativePath,
    content: input.content,
    expectedSha256: previousSha256,
    currentSha256: sha256(
      Buffer.from(input.content, "utf8"),
    ),
    byteLength,
  };
  return {
    executionInput,
    resources: [
      {
        key: workspaceId,
        kind: "workspace",
        displayRef: workspaceRoot,
      },
      {
        key: fileId,
        kind: "file",
        displayRef: relativePath,
      },
    ],
    resolutionSummary:
      "Resolved one exact trusted-workspace text file",
  };
}

function receiptFromHost(
  idempotencyKey: string,
  host: ExecutorHostResponse,
): ActionExecutionReceipt {
  const output: WriteTextFileReceiptOutput = { host };
  const evidence =
    host.status === "ok" ? host.result : undefined;
  return {
    receiptId: `receipt-${hashActionValue({
      idempotencyKey,
      output,
    }).slice(0, 32)}`,
    idempotencyKey,
    commitObserved: !!evidence,
    ...(evidence
      ? {
          committedAt: evidence.committedAt,
          evidenceRef: `file-write-${evidence.operationId}`,
        }
      : {}),
    output,
  };
}

async function verifyWriteTextFileReceipt(
  receipt: ActionExecutionReceipt,
  executor: FileWriteExecutor,
  resultSchema: ActionJsonSchema,
): Promise<VerifiedActionResult<WriteTextFileResult>> {
  const host = receiptHostResponse(receipt);
  if (!host) {
    return {
      status: "unknown",
      outcomeCategory: "file_write_receipt_invalid",
      reconciliationRequired: true,
    };
  }
  if (host.status !== "ok") {
    return host.status === "failed_final"
      ? {
          status: "failed_final",
          outcomeCategory: host.category,
          safeMessage:
            "The file was not written because a safety check failed.",
        }
      : {
          status: "unknown",
          outcomeCategory: host.category,
          reconciliationRequired: true,
        };
  }
  if (!receipt.commitObserved) {
    return {
      status: "unknown",
      outcomeCategory:
        "file_write_commit_evidence_missing",
      reconciliationRequired: true,
    };
  }
  const verified = await executor.verify({
    evidence: host.result,
  });
  if (verified.status !== "ok") {
    return verified.status === "failed_final"
      ? {
          status: "failed_final",
          outcomeCategory: verified.category,
          safeMessage:
            "The file postcondition could not be verified.",
        }
      : {
          status: "unknown",
          outcomeCategory: verified.category,
          reconciliationRequired: true,
        };
  }
  const result = normalizeActionResult(
    resultFromEvidence(verified.result),
    resultSchema,
  ) as WriteTextFileResult;
  return {
    status: "verified",
    result,
    outcomeCategory: "file_write_verified",
  };
}

function receiptHostResponse(
  receipt: ActionExecutionReceipt,
): ExecutorHostResponse | undefined {
  if (
    !receipt ||
    !receipt.output ||
    typeof receipt.output !== "object"
  ) {
    return undefined;
  }
  const host = (
    receipt.output as WriteTextFileReceiptOutput
  ).host;
  if (
    !host ||
    host.schemaVersion !== 1 ||
    typeof host.requestId !== "string" ||
    typeof host.category !== "string" ||
    !["ok", "failed_final", "unknown"].includes(
      host.status,
    )
  ) {
    return undefined;
  }
  return host;
}

function successfulEvidence(
  receipt: ActionExecutionReceipt,
): FileWriteEvidence | undefined {
  const host = receiptHostResponse(receipt);
  return host?.status === "ok" &&
    receipt.commitObserved
    ? host.result
    : undefined;
}

function resultFromEvidence(
  evidence: FileWriteEvidence,
): WriteTextFileResult {
  return {
    workspaceId: evidence.workspaceId,
    fileId: evidence.fileId,
    relativePath: evidence.relativePath,
    previousSha256: evidence.previousSha256,
    currentSha256: evidence.currentSha256,
    byteLength: evidence.byteLength,
  };
}

function validateOptions(
  options: WriteTextFileActionOptions,
): void {
  if (
    !options ||
    !options.executor ||
    typeof options.executor.execute !== "function" ||
    typeof options.executor.verify !== "function" ||
    typeof options.executor.compensate !== "function" ||
    (options.fileSystem !== undefined &&
      (typeof options.fileSystem.realpath !== "function" ||
        typeof options.fileSystem.lstat !== "function" ||
        typeof options.fileSystem.readFile !== "function"))
  ) {
    throw new Error(
      "Invalid write-text-file action options",
    );
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

function canonicalPath(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32"
    ? normalized.toLocaleLowerCase("en-US")
    : normalized;
}

function sha256(value: Buffer): string {
  return createHash("sha256")
    .update(value)
    .digest("hex");
}

function isNotFound(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
