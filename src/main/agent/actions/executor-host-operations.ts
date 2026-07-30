import {
  createHash,
  randomBytes,
} from "crypto";
import { promises as fs } from "fs";
import * as path from "path";
import {
  EXECUTOR_HOST_MAX_MESSAGE_BYTES,
  EXECUTOR_HOST_SCHEMA_VERSION,
  WRITE_TEXT_FILE_MAX_BYTES,
  type CompensateFileWritePayload,
  type ExecuteFileWritePayload,
  type ExecutorHostRequest,
  type ExecutorHostResponse,
  type FileWriteEvidence,
  type VerifyFileWritePayload,
} from "./executor-host-contracts";
import { hashActionValue } from "./schema";

const MAX_PREIMAGE_BYTES = 256 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HASH = /^[a-f0-9]{64}$/;

interface FileWriteOperationRecord
  extends FileWriteEvidence {
  state: "prepared" | "committed" | "compensated";
  workspaceRoot: string;
  expectedSha256: string;
  backupFile: string | null;
}

interface TargetState {
  exists: boolean;
  sha256: string;
  bytes?: Buffer;
}

class HostFault extends Error {
  constructor(
    readonly status: "failed_final" | "unknown",
    readonly category: string,
  ) {
    super(category);
    this.name = "HostFault";
  }
}

/**
 * Strict host-side dispatcher. It contains no general command, process, UI,
 * network, or arbitrary-path operation. Every request is revalidated inside
 * the child process before touching the filesystem.
 */
export async function handleExecutorHostRequest(
  request: ExecutorHostRequest,
  backupRoot: string,
): Promise<ExecutorHostResponse> {
  let requestId = "invalid-request";
  try {
    validateEnvelope(request, backupRoot);
    requestId = request.requestId;
    switch (request.operation) {
      case "developer.write_text_file.execute":
        return ok(
          requestId,
          "file_write_committed",
          await executeFileWrite(
            request.payload,
            backupRoot,
          ),
        );
      case "developer.write_text_file.verify":
        return ok(
          requestId,
          "file_write_verified",
          await verifyFileWrite(
            request.payload,
            backupRoot,
          ),
        );
      case "developer.write_text_file.compensate":
        return ok(
          requestId,
          "file_write_compensated",
          await compensateFileWrite(
            request.payload,
            backupRoot,
          ),
        );
    }
  } catch (error) {
    const fault =
      error instanceof HostFault
        ? error
        : new HostFault("unknown", "executor_host_fault");
    return {
      schemaVersion: EXECUTOR_HOST_SCHEMA_VERSION,
      requestId,
      status: fault.status,
      category: safeCategory(fault.category),
    };
  }
}

async function executeFileWrite(
  input: ExecuteFileWritePayload,
  backupRoot: string,
): Promise<FileWriteEvidence> {
  validateExecutePayload(input);
  const target = await resolveTarget(
    input.workspaceRoot,
    input.workspaceId,
    input.fileId,
    input.relativePath,
  );
  const operationId = operationIdFor(
    input.idempotencyKey,
  );
  const paths = await operationPaths(
    backupRoot,
    operationId,
  );
  const content = Buffer.from(input.content, "utf8");
  if (
    content.byteLength !== input.byteLength ||
    sha256(content) !== input.currentSha256
  ) {
    throw new HostFault(
      "failed_final",
      "file_write_content_integrity_mismatch",
    );
  }

  const existing = await readOperation(paths.record);
  if (existing) {
    assertOperationIdentity(existing, input, operationId);
    const current = await readTarget(target, false);
    if (existing.state === "compensated") {
      throw new HostFault(
        "failed_final",
        "file_write_already_compensated",
      );
    }
    if (current.sha256 === input.currentSha256) {
      const committed =
        existing.state === "committed"
          ? existing
          : await commitRecord(existing, paths.record);
      return evidenceFromRecord(committed);
    }
    if (current.sha256 !== input.expectedSha256) {
      throw new HostFault(
        "unknown",
        "file_write_target_diverged",
      );
    }
  }

  const before = await readTarget(target, true);
  if (before.sha256 !== input.expectedSha256) {
    throw new HostFault(
      "failed_final",
      "file_write_precondition_changed",
    );
  }
  const record: FileWriteOperationRecord =
    existing ?? {
      operationId,
      state: "prepared",
      workspaceRoot: target.workspaceRoot,
      workspaceId: input.workspaceId,
      fileId: input.fileId,
      relativePath: input.relativePath,
      expectedSha256: input.expectedSha256,
      previousSha256: before.sha256,
      currentSha256: input.currentSha256,
      byteLength: input.byteLength,
      committedAt: 0,
      backupFile: before.exists
        ? path.basename(paths.backup)
        : null,
    };
  if (!existing) {
    if (before.bytes) {
      await writeBackup(
        paths.backup,
        before.bytes,
        before.sha256,
      );
    }
    await writeRecord(paths.record, record);
  }
  await atomicReplace(target.absolutePath, content);
  const after = await readTarget(target, false);
  if (after.sha256 !== input.currentSha256) {
    throw new HostFault(
      "unknown",
      "file_write_postcondition_unknown",
    );
  }
  return evidenceFromRecord(
    await commitRecord(record, paths.record),
  );
}

async function verifyFileWrite(
  input: VerifyFileWritePayload,
  backupRoot: string,
): Promise<FileWriteEvidence> {
  validateEvidence(input?.evidence);
  const paths = await operationPaths(
    backupRoot,
    input.evidence.operationId,
  );
  const record = await requireOperation(paths.record);
  assertEvidenceMatchesRecord(input.evidence, record);
  const target = await resolveTarget(
    record.workspaceRoot,
    record.workspaceId,
    record.fileId,
    record.relativePath,
  );
  const current = await readTarget(target, false);
  if (
    record.state !== "committed" ||
    current.sha256 !== record.currentSha256
  ) {
    throw new HostFault(
      "unknown",
      "file_write_verification_mismatch",
    );
  }
  return evidenceFromRecord(record);
}

async function compensateFileWrite(
  input: CompensateFileWritePayload,
  backupRoot: string,
): Promise<FileWriteEvidence> {
  validateEvidence(input?.evidence);
  if (!ID.test(input.idempotencyKey)) {
    throw new HostFault(
      "failed_final",
      "file_write_compensation_id_invalid",
    );
  }
  const paths = await operationPaths(
    backupRoot,
    input.evidence.operationId,
  );
  const record = await requireOperation(paths.record);
  assertEvidenceMatchesRecord(input.evidence, record);
  const target = await resolveTarget(
    record.workspaceRoot,
    record.workspaceId,
    record.fileId,
    record.relativePath,
  );
  const current = await readTarget(target, false);
  if (
    record.state === "compensated" &&
    current.sha256 === record.previousSha256
  ) {
    return evidenceFromRecord(record);
  }
  if (
    record.state !== "committed" ||
    current.sha256 !== record.currentSha256
  ) {
    throw new HostFault(
      "unknown",
      "file_write_compensation_target_diverged",
    );
  }
  if (record.previousSha256 === "absent") {
    await fs.unlink(target.absolutePath);
  } else {
    if (!record.backupFile) {
      throw new HostFault(
        "unknown",
        "file_write_backup_missing",
      );
    }
    const backupPath = path.join(
      paths.directory,
      record.backupFile,
    );
    if (
      path.dirname(backupPath) !== paths.directory ||
      path.basename(backupPath) !== record.backupFile
    ) {
      throw new HostFault(
        "unknown",
        "file_write_backup_reference_invalid",
      );
    }
    const backup = await fs.readFile(backupPath);
    if (
      backup.byteLength > MAX_PREIMAGE_BYTES ||
      sha256(backup) !== record.previousSha256
    ) {
      throw new HostFault(
        "unknown",
        "file_write_backup_integrity_mismatch",
      );
    }
    await atomicReplace(target.absolutePath, backup);
  }
  const restored = await readTarget(target, false);
  if (restored.sha256 !== record.previousSha256) {
    throw new HostFault(
      "unknown",
      "file_write_compensation_postcondition_unknown",
    );
  }
  const compensated: FileWriteOperationRecord = {
    ...record,
    state: "compensated",
  };
  await writeRecord(paths.record, compensated);
  return evidenceFromRecord(compensated);
}

async function resolveTarget(
  workspaceRoot: string,
  workspaceId: string,
  fileId: string,
  relativePath: string,
): Promise<{
  workspaceRoot: string;
  absolutePath: string;
}> {
  if (
    typeof workspaceRoot !== "string" ||
    !path.isAbsolute(workspaceRoot) ||
    !HASH.test(workspaceId) ||
    !HASH.test(fileId)
  ) {
    throw new HostFault(
      "failed_final",
      "file_write_target_invalid",
    );
  }
  const normalized = normalizeRelativeFilePath(relativePath);
  const canonicalRoot = await fs.realpath(workspaceRoot);
  if (
    canonicalPath(canonicalRoot) !==
      canonicalPath(workspaceRoot) ||
    hashActionValue(canonicalPath(canonicalRoot)) !==
      workspaceId ||
    hashActionValue({
      workspaceId,
      relativePath: normalized,
    }) !== fileId
  ) {
    throw new HostFault(
      "failed_final",
      "file_write_workspace_identity_changed",
    );
  }
  const lexicalTarget = path.join(
    canonicalRoot,
    ...normalized.split("/"),
  );
  const parent = await fs.realpath(path.dirname(lexicalTarget));
  if (!isWithin(canonicalRoot, parent)) {
    throw new HostFault(
      "failed_final",
      "file_write_parent_escaped_workspace",
    );
  }
  return {
    workspaceRoot: canonicalRoot,
    absolutePath: path.join(
      parent,
      path.basename(lexicalTarget),
    ),
  };
}

async function readTarget(
  target: { absolutePath: string },
  includeBytes: boolean,
): Promise<TargetState> {
  let stat;
  try {
    stat = await fs.lstat(target.absolutePath);
  } catch (error) {
    if (isNotFound(error)) {
      return { exists: false, sha256: "absent" };
    }
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new HostFault(
      "failed_final",
      "file_write_target_not_regular_file",
    );
  }
  if (stat.size > MAX_PREIMAGE_BYTES) {
    throw new HostFault(
      "failed_final",
      "file_write_preimage_too_large",
    );
  }
  const bytes = await fs.readFile(target.absolutePath);
  if (bytes.byteLength > MAX_PREIMAGE_BYTES) {
    throw new HostFault(
      "failed_final",
      "file_write_preimage_too_large",
    );
  }
  return {
    exists: true,
    sha256: sha256(bytes),
    ...(includeBytes ? { bytes } : {}),
  };
}

async function operationPaths(
  backupRoot: string,
  operationId: string,
): Promise<{
  directory: string;
  record: string;
  backup: string;
}> {
  if (
    typeof backupRoot !== "string" ||
    !path.isAbsolute(backupRoot) ||
    !/^write-[a-f0-9]{40}$/.test(operationId)
  ) {
    throw new HostFault(
      "failed_final",
      "executor_backup_scope_invalid",
    );
  }
  const directory = path.join(backupRoot, "file-write-v1");
  await fs.mkdir(directory, {
    recursive: true,
    mode: 0o700,
  });
  return {
    directory,
    record: path.join(directory, `${operationId}.json`),
    backup: path.join(directory, `${operationId}.bin`),
  };
}

async function readOperation(
  recordPath: string,
): Promise<FileWriteOperationRecord | null> {
  try {
    const encoded = await fs.readFile(recordPath, "utf8");
    if (
      Buffer.byteLength(encoded, "utf8") >
      EXECUTOR_HOST_MAX_MESSAGE_BYTES
    ) {
      throw new Error("record too large");
    }
    const record = JSON.parse(
      encoded,
    ) as FileWriteOperationRecord;
    validateRecord(record);
    return record;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw new HostFault(
      "unknown",
      "file_write_operation_record_invalid",
    );
  }
}

async function requireOperation(
  recordPath: string,
): Promise<FileWriteOperationRecord> {
  const record = await readOperation(recordPath);
  if (!record) {
    throw new HostFault(
      "unknown",
      "file_write_operation_record_missing",
    );
  }
  return record;
}

async function writeBackup(
  backupPath: string,
  bytes: Buffer,
  expectedHash: string,
): Promise<void> {
  try {
    await fs.writeFile(backupPath, bytes, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    const existing = await fs.readFile(backupPath);
    if (sha256(existing) !== expectedHash) {
      throw new HostFault(
        "unknown",
        "file_write_backup_collision",
      );
    }
  }
}

async function writeRecord(
  recordPath: string,
  record: FileWriteOperationRecord,
): Promise<void> {
  validateRecord(record);
  const encoded = JSON.stringify(record);
  if (
    Buffer.byteLength(encoded, "utf8") >
    EXECUTOR_HOST_MAX_MESSAGE_BYTES
  ) {
    throw new HostFault(
      "unknown",
      "file_write_operation_record_too_large",
    );
  }
  const temporary = `${recordPath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporary, encoded, {
      flag: "wx",
      mode: 0o600,
    });
    await fs.rename(temporary, recordPath);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

async function atomicReplace(
  targetPath: string,
  bytes: Buffer,
): Promise<void> {
  const temporary = path.join(
    path.dirname(targetPath),
    `.foxy-write-${randomBytes(12).toString("hex")}.tmp`,
  );
  let handle;
  try {
    handle = await fs.open(temporary, "wx", 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, targetPath);
  } finally {
    await handle?.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

async function commitRecord(
  record: FileWriteOperationRecord,
  recordPath: string,
): Promise<FileWriteOperationRecord> {
  const committed = {
    ...record,
    state: "committed" as const,
    committedAt:
      record.committedAt > 0
        ? record.committedAt
        : Date.now(),
  };
  await writeRecord(recordPath, committed);
  return committed;
}

function validateEnvelope(
  request: ExecutorHostRequest,
  backupRoot: string,
): void {
  let bytes = Number.POSITIVE_INFINITY;
  try {
    bytes = Buffer.byteLength(
      JSON.stringify(request),
      "utf8",
    );
  } catch {
    // handled by the fail-closed condition below
  }
  if (
    !request ||
    request.schemaVersion !==
      EXECUTOR_HOST_SCHEMA_VERSION ||
    !ID.test(request.requestId) ||
    ![
      "developer.write_text_file.execute",
      "developer.write_text_file.verify",
      "developer.write_text_file.compensate",
    ].includes(request.operation) ||
    bytes > EXECUTOR_HOST_MAX_MESSAGE_BYTES ||
    typeof backupRoot !== "string" ||
    !path.isAbsolute(backupRoot)
  ) {
    throw new HostFault(
      "failed_final",
      "executor_host_request_invalid",
    );
  }
}

function validateExecutePayload(
  input: ExecuteFileWritePayload,
): void {
  const bytes =
    typeof input?.content === "string"
      ? Buffer.byteLength(input.content, "utf8")
      : -1;
  if (
    !input ||
    !HASH.test(input.workspaceId) ||
    !HASH.test(input.fileId) ||
    !(
      input.expectedSha256 === "absent" ||
      HASH.test(input.expectedSha256)
    ) ||
    !HASH.test(input.currentSha256) ||
    !ID.test(input.idempotencyKey) ||
    !Number.isSafeInteger(input.byteLength) ||
    input.byteLength < 0 ||
    input.byteLength > WRITE_TEXT_FILE_MAX_BYTES ||
    bytes !== input.byteLength
  ) {
    throw new HostFault(
      "failed_final",
      "file_write_request_invalid",
    );
  }
  normalizeRelativeFilePath(input.relativePath);
}

function validateEvidence(
  evidence: FileWriteEvidence,
): void {
  if (
    !evidence ||
    !/^write-[a-f0-9]{40}$/.test(evidence.operationId) ||
    !HASH.test(evidence.workspaceId) ||
    !HASH.test(evidence.fileId) ||
    !(
      evidence.previousSha256 === "absent" ||
      HASH.test(evidence.previousSha256)
    ) ||
    !HASH.test(evidence.currentSha256) ||
    !Number.isSafeInteger(evidence.byteLength) ||
    evidence.byteLength < 0 ||
    evidence.byteLength > WRITE_TEXT_FILE_MAX_BYTES ||
    !Number.isSafeInteger(evidence.committedAt) ||
    evidence.committedAt < 0
  ) {
    throw new HostFault(
      "failed_final",
      "file_write_evidence_invalid",
    );
  }
  normalizeRelativeFilePath(evidence.relativePath);
}

function validateRecord(
  record: FileWriteOperationRecord,
): void {
  validateEvidence(record);
  if (
    !["prepared", "committed", "compensated"].includes(
      record.state,
    ) ||
    typeof record.workspaceRoot !== "string" ||
    !path.isAbsolute(record.workspaceRoot) ||
    record.expectedSha256 !== record.previousSha256 ||
    !(
      record.backupFile === null ||
      record.backupFile === `${record.operationId}.bin`
    )
  ) {
    throw new Error("invalid operation record");
  }
}

function assertOperationIdentity(
  record: FileWriteOperationRecord,
  input: ExecuteFileWritePayload,
  operationId: string,
): void {
  if (
    record.operationId !== operationId ||
    canonicalPath(record.workspaceRoot) !==
      canonicalPath(input.workspaceRoot) ||
    record.workspaceId !== input.workspaceId ||
    record.fileId !== input.fileId ||
    record.relativePath !== input.relativePath ||
    record.expectedSha256 !== input.expectedSha256 ||
    record.currentSha256 !== input.currentSha256 ||
    record.byteLength !== input.byteLength
  ) {
    throw new HostFault(
      "unknown",
      "file_write_idempotency_conflict",
    );
  }
}

function assertEvidenceMatchesRecord(
  evidence: FileWriteEvidence,
  record: FileWriteOperationRecord,
): void {
  if (
    evidence.operationId !== record.operationId ||
    evidence.workspaceId !== record.workspaceId ||
    evidence.fileId !== record.fileId ||
    evidence.relativePath !== record.relativePath ||
    evidence.previousSha256 !== record.previousSha256 ||
    evidence.currentSha256 !== record.currentSha256 ||
    evidence.byteLength !== record.byteLength ||
    evidence.committedAt !== record.committedAt
  ) {
    throw new HostFault(
      "unknown",
      "file_write_evidence_mismatch",
    );
  }
}

export function normalizeRelativeFilePath(
  value: string,
): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 500 ||
    value.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    path.posix.isAbsolute(value)
  ) {
    throw new HostFault(
      "failed_final",
      "file_write_relative_path_invalid",
    );
  }
  const normalized = path.posix.normalize(value);
  const segments = normalized.split("/");
  if (
    normalized !== value ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === "..",
    ) ||
    segments[0].toLocaleLowerCase("en-US") === ".git" ||
    segments[0].toLocaleLowerCase("en-US") === ".foxy"
  ) {
    throw new HostFault(
      "failed_final",
      "file_write_relative_path_invalid",
    );
  }
  return normalized;
}

function operationIdFor(
  idempotencyKey: string,
): string {
  return `write-${createHash("sha256")
    .update(`foxy-file-write-v1\0${idempotencyKey}`)
    .digest("hex")
    .slice(0, 40)}`;
}

function evidenceFromRecord(
  record: FileWriteOperationRecord,
): FileWriteEvidence {
  return {
    operationId: record.operationId,
    workspaceId: record.workspaceId,
    fileId: record.fileId,
    relativePath: record.relativePath,
    previousSha256: record.previousSha256,
    currentSha256: record.currentSha256,
    byteLength: record.byteLength,
    committedAt: record.committedAt,
  };
}

function ok(
  requestId: string,
  category: string,
  result: FileWriteEvidence,
): ExecutorHostResponse {
  return {
    schemaVersion: EXECUTOR_HOST_SCHEMA_VERSION,
    requestId,
    status: "ok",
    category,
    result,
  };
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

function isAlreadyExists(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "EEXIST"
  );
}

function safeCategory(value: string): string {
  return String(value)
    .replace(/[^A-Za-z0-9._:-]/g, "_")
    .slice(0, 128) || "executor_host_fault";
}
