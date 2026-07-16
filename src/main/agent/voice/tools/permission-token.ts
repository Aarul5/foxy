import { randomUUID } from "crypto";
import { hashVoiceInvocation } from "./schema";
import type {
  AuthorizedVoiceToolInvocation,
  VoiceAuthorizationContext,
  VoiceToolRegistration,
} from "./types";

export type BoundPermissionState =
  | "pending"
  | "approved"
  | "consumed"
  | "declined"
  | "expired"
  | "invalidated";

export interface BoundPermissionRequest {
  requestId: string;
  principalId: string;
  sessionId: string;
  turnId: number;
  generation: number;
  profileRevision: string;
  toolName: string;
  toolVersion: string;
  normalizedArguments: Record<string, unknown>;
  normalizedArgumentHash: string;
  preview: string;
  humanPreviewHash: string;
  invocationHash: string;
  riskClass: VoiceToolRegistration["riskClass"];
  createdAtMs: number;
  expiresAtMs: number;
  singleUseNonce: string;
  idempotencyKey: string;
  state: BoundPermissionState;
  invalidationReason?: string;
}

export interface BoundPermissionEngineOptions {
  now?: () => number;
  idFactory?: () => string;
  ttlMs?: number;
}

export class BoundPermissionError extends Error {
  readonly code = "VOICE_PERMISSION_INVALID";

  constructor(readonly reason: string) {
    super(`Voice permission denied: ${reason}`);
    this.name = "BoundPermissionError";
  }
}

/** In-memory single-session authority. It stores hashes/metadata, never secrets. */
export class BoundPermissionEngine {
  private readonly requests = new Map<string, BoundPermissionRequest>();
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly ttlMs: number;
  private activeRequestId: string | null = null;

  constructor(options: BoundPermissionEngineOptions = {}) {
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.ttlMs = Math.max(1_000, Math.min(120_000, options.ttlMs ?? 30_000));
  }

  create(
    tool: VoiceToolRegistration,
    arguments_: Record<string, unknown>,
    preview: string,
    context: VoiceAuthorizationContext,
    idempotencyKey?: string,
  ): BoundPermissionRequest {
    this.invalidateActive("superseded-by-new-permission");
    const createdAtMs = this.now();
    const normalizedArgumentHash = hashVoiceInvocation(
      tool.name,
      tool.version,
      arguments_,
      "",
    );
    const humanPreviewHash = hashVoiceInvocation("preview", "1", {}, preview);
    const request: BoundPermissionRequest = {
      requestId: this.idFactory(),
      principalId: context.principalId,
      sessionId: context.sessionId,
      turnId: context.turnId,
      generation: context.generation,
      profileRevision: context.profileRevision,
      toolName: tool.name,
      toolVersion: tool.version,
      normalizedArguments: deepFreezeClone(arguments_),
      normalizedArgumentHash,
      preview,
      humanPreviewHash,
      invocationHash: hashVoiceInvocation(tool.name, tool.version, arguments_, preview),
      riskClass: tool.riskClass,
      createdAtMs,
      expiresAtMs: createdAtMs + this.ttlMs,
      singleUseNonce: this.idFactory(),
      idempotencyKey: idempotencyKey ?? this.idFactory(),
      state: "pending",
    };
    this.requests.set(request.requestId, request);
    this.activeRequestId = request.requestId;
    return cloneRequest(request);
  }

  approve(
    requestId: string,
    context: VoiceAuthorizationContext,
  ): AuthorizedVoiceToolInvocation {
    const request = this.require(requestId);
    this.assertUsable(request, "pending", context);
    request.state = "approved";
    return toInvocation(request);
  }

  consume(
    authorization: AuthorizedVoiceToolInvocation,
    tool: VoiceToolRegistration,
    actualArguments: Record<string, unknown>,
    context: VoiceAuthorizationContext,
  ): BoundPermissionRequest {
    const request = this.require(authorization.requestId);
    this.assertUsable(request, "approved", context);
    if (
      authorization.authorizationNonce !== request.singleUseNonce ||
      authorization.invocationHash !== request.invocationHash
    ) {
      this.invalidate(request, "authorization-token-mismatch");
      throw new BoundPermissionError("authorization-token-mismatch");
    }
    if (tool.name !== request.toolName || tool.version !== request.toolVersion) {
      this.invalidate(request, "tool-version-changed");
      throw new BoundPermissionError("tool-version-changed");
    }
    const actualHash = hashVoiceInvocation(
      tool.name,
      tool.version,
      actualArguments,
      request.preview,
    );
    if (actualHash !== request.invocationHash) {
      this.invalidate(request, "arguments-or-preview-mutated");
      throw new BoundPermissionError("arguments-or-preview-mutated");
    }
    request.state = "consumed";
    this.activeRequestId = null;
    return cloneRequest(request);
  }

  decline(requestId: string): boolean {
    const request = this.requests.get(requestId);
    if (!request || (request.state !== "pending" && request.state !== "approved")) return false;
    request.state = "declined";
    request.invalidationReason = "user-declined";
    if (this.activeRequestId === requestId) this.activeRequestId = null;
    return true;
  }

  invalidateActive(reason: string): boolean {
    if (!this.activeRequestId) return false;
    const request = this.requests.get(this.activeRequestId);
    this.activeRequestId = null;
    if (!request || request.state === "consumed") return false;
    this.invalidate(request, reason);
    return true;
  }

  getActive(): BoundPermissionRequest | null {
    if (!this.activeRequestId) return null;
    const request = this.requests.get(this.activeRequestId);
    if (!request) return null;
    if (this.now() > request.expiresAtMs && (request.state === "pending" || request.state === "approved")) {
      request.state = "expired";
      request.invalidationReason = "expired";
      this.activeRequestId = null;
    }
    return cloneRequest(request);
  }

  get(requestId: string): BoundPermissionRequest | null {
    const request = this.requests.get(requestId);
    return request ? cloneRequest(request) : null;
  }

  private require(requestId: string): BoundPermissionRequest {
    const request = this.requests.get(requestId);
    if (!request) throw new BoundPermissionError("unknown-request");
    return request;
  }

  private assertUsable(
    request: BoundPermissionRequest,
    state: BoundPermissionState,
    context: VoiceAuthorizationContext,
  ): void {
    if (this.now() > request.expiresAtMs) {
      request.state = "expired";
      request.invalidationReason = "expired";
      if (this.activeRequestId === request.requestId) this.activeRequestId = null;
      throw new BoundPermissionError("expired");
    }
    if (request.state !== state) throw new BoundPermissionError(`state-${request.state}`);
    const mismatch = contextMismatch(request, context);
    if (mismatch) {
      this.invalidate(request, mismatch);
      throw new BoundPermissionError(mismatch);
    }
  }

  private invalidate(request: BoundPermissionRequest, reason: string): void {
    request.state = "invalidated";
    request.invalidationReason = reason;
    if (this.activeRequestId === request.requestId) this.activeRequestId = null;
  }
}

function contextMismatch(
  request: BoundPermissionRequest,
  context: VoiceAuthorizationContext,
): string | null {
  if (request.principalId !== context.principalId) return "wrong-principal";
  if (request.sessionId !== context.sessionId) return "wrong-session";
  if (request.turnId !== context.turnId) return "wrong-turn";
  if (request.generation !== context.generation) return "wrong-generation";
  if (request.profileRevision !== context.profileRevision) return "profile-changed";
  return null;
}

function toInvocation(request: BoundPermissionRequest): AuthorizedVoiceToolInvocation {
  return {
    requestId: request.requestId,
    toolName: request.toolName,
    toolVersion: request.toolVersion,
    arguments: deepFreezeClone(request.normalizedArguments),
    preview: request.preview,
    invocationHash: request.invocationHash,
    authorizationNonce: request.singleUseNonce,
    idempotencyKey: request.idempotencyKey,
    expiresAtMs: request.expiresAtMs,
  };
}

function cloneRequest(request: BoundPermissionRequest): BoundPermissionRequest {
  return { ...request, normalizedArguments: deepFreezeClone(request.normalizedArguments) };
}

function deepFreezeClone<T>(value: T): T {
  if (Array.isArray(value)) return Object.freeze(value.map(deepFreezeClone)) as T;
  if (typeof value === "object" && value !== null) {
    const output: Record<string, unknown> = Object.create(null);
    for (const [key, child] of Object.entries(value as Record<string, unknown>))
      output[key] = deepFreezeClone(child);
    return Object.freeze(output) as T;
  }
  return value;
}
