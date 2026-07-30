export const EXECUTOR_HOST_SCHEMA_VERSION = 1 as const;
export const EXECUTOR_HOST_MAX_MESSAGE_BYTES = 64 * 1024;
export const WRITE_TEXT_FILE_MAX_BYTES = 16 * 1024;

export type ExecutorHostOperation =
  | "developer.write_text_file.execute"
  | "developer.write_text_file.verify"
  | "developer.write_text_file.compensate";

export interface FileWriteEvidence {
  operationId: string;
  workspaceId: string;
  fileId: string;
  relativePath: string;
  previousSha256: string;
  currentSha256: string;
  byteLength: number;
  committedAt: number;
}

export interface ExecuteFileWritePayload {
  workspaceRoot: string;
  workspaceId: string;
  fileId: string;
  relativePath: string;
  content: string;
  expectedSha256: string;
  currentSha256: string;
  byteLength: number;
  idempotencyKey: string;
}

export interface VerifyFileWritePayload {
  evidence: FileWriteEvidence;
}

export interface CompensateFileWritePayload {
  evidence: FileWriteEvidence;
  idempotencyKey: string;
}

export type ExecutorHostRequest =
  | ExecutorHostRequestBase<
      "developer.write_text_file.execute",
      ExecuteFileWritePayload
    >
  | ExecutorHostRequestBase<
      "developer.write_text_file.verify",
      VerifyFileWritePayload
    >
  | ExecutorHostRequestBase<
      "developer.write_text_file.compensate",
      CompensateFileWritePayload
    >;

interface ExecutorHostRequestBase<
  TOperation extends ExecutorHostOperation,
  TPayload,
> {
  schemaVersion: typeof EXECUTOR_HOST_SCHEMA_VERSION;
  requestId: string;
  operation: TOperation;
  payload: TPayload;
}

export type ExecutorHostResponse =
  | {
      schemaVersion: typeof EXECUTOR_HOST_SCHEMA_VERSION;
      requestId: string;
      status: "ok";
      category: string;
      result: FileWriteEvidence;
    }
  | {
      schemaVersion: typeof EXECUTOR_HOST_SCHEMA_VERSION;
      requestId: string;
      status: "failed_final" | "unknown";
      category: string;
    };

export interface FileWriteExecutor {
  execute(
    payload: ExecuteFileWritePayload,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<ExecutorHostResponse>;
  verify(
    payload: VerifyFileWritePayload,
  ): Promise<ExecutorHostResponse>;
  compensate(
    payload: CompensateFileWritePayload,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<ExecutorHostResponse>;
}
