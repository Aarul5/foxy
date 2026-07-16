import { createHash, randomUUID } from "crypto";
import { BoundPermissionEngine, BoundPermissionError } from "./permission-token";
import { VoiceToolPolicyEvaluator } from "./policy-evaluator";
import { hashVoiceInvocation, stableJson } from "./schema";
import { VoiceToolRegistry } from "./tool-registry";
import type {
  AuthorizedVoiceToolInvocation,
  StructuredVoiceToolProposal,
  VoiceAuthorizationContext,
  VoicePolicyContext,
  VoiceToolAuditEvent,
  VoiceToolProposalDisplay,
  VoiceToolRegistration,
} from "./types";

export interface VoiceToolHookEvent {
  hookEventName: "PreToolUse" | "PostToolUse" | "PostToolUseFailure";
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId?: string;
  sessionId?: string;
}

export interface VoiceToolHookDecision {
  allow: boolean;
  reason: string;
  updatedInput?: Record<string, unknown>;
}

export type VoiceToolExecutionStatus =
  | "approved"
  | "started"
  | "completed"
  | "failed"
  | "unknown"
  | "quarantined";

interface ExecutionLedgerEntry {
  requestId: string;
  invocationHash: string;
  idempotencyKey: string;
  toolName: string;
  toolVersion: string;
  status: VoiceToolExecutionStatus;
  toolUseId?: string;
  startedAtMs?: number;
  finishedAtMs?: number;
  resultHash?: string;
  reason?: string;
}

export interface AuthorizedToolRouterOptions {
  registry: VoiceToolRegistry;
  policy?: VoiceToolPolicyEvaluator;
  permissions?: BoundPermissionEngine;
  context: () => VoicePolicyContext;
  now?: () => number;
  idFactory?: () => string;
  audit?: (event: VoiceToolAuditEvent) => void;
  maxResultBytes?: number;
}

export class VoiceToolExecutionError extends Error {
  readonly code = "VOICE_TOOL_EXECUTION_FAILED";

  constructor(
    message: string,
    readonly outcome: "not_applied" | "unknown" = "unknown",
  ) {
    super(message);
    this.name = "VoiceToolExecutionError";
  }
}

export class VoiceToolResultQuarantinedError extends Error {
  readonly code = "VOICE_TOOL_RESULT_QUARANTINED";

  constructor() {
    super("Tool result belongs to an interrupted voice generation");
    this.name = "VoiceToolResultQuarantinedError";
  }
}

export class AuthorizedToolRouter {
  private readonly policy: VoiceToolPolicyEvaluator;
  private readonly permissions: BoundPermissionEngine;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly ledger = new Map<string, ExecutionLedgerEntry>();
  private activeInvocation: AuthorizedVoiceToolInvocation | null = null;
  private activeRequestId: string | null = null;
  private readonly maxResultBytes: number;

  constructor(private readonly options: AuthorizedToolRouterOptions) {
    this.policy = options.policy ?? new VoiceToolPolicyEvaluator();
    this.permissions = options.permissions ?? new BoundPermissionEngine();
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.maxResultBytes = Math.max(1_024, options.maxResultBytes ?? 64 * 1024);
  }

  propose(proposal: StructuredVoiceToolProposal): VoiceToolProposalDisplay {
    let tool: VoiceToolRegistration;
    let arguments_: Record<string, unknown>;
    let preview: string;
    try {
      tool = this.options.registry.resolve(proposal.tool, proposal.version);
      arguments_ = this.options.registry.validate(tool, proposal.arguments);
      preview = this.options.registry.preview(tool, arguments_);
    } catch (error) {
      this.audit({ kind: "denied", toolName: proposal.tool, reason: "unknown-or-invalid" });
      return {
        preview: "I can't safely run that action.",
        structured: true,
        denialReason: error instanceof Error ? error.message : "Invalid tool proposal",
      };
    }

    const context = this.options.context();
    const decision = this.policy.evaluate(tool, context);
    const invocationHash = hashVoiceInvocation(tool.name, tool.version, arguments_, preview);
    this.audit({
      kind: "proposed",
      toolName: tool.name,
      toolVersion: tool.version,
      invocationHash,
      riskClass: tool.riskClass,
    });
    if (decision.kind === "deny") {
      this.audit({ kind: "denied", toolName: tool.name, invocationHash, reason: decision.reason });
      return {
        preview: "I can't run that action under the current policy.",
        structured: true,
        denialReason: decision.reason,
      };
    }
    if (decision.kind === "allow") {
      return {
        preview,
        structured: true,
        denialReason: "Write proposals must require approval",
      };
    }

    const prior = this.ledger.get(invocationHash);
    if (prior?.status === "completed")
      return {
        preview: "That exact action already completed, so I won't repeat it.",
        structured: true,
        denialReason: "already-completed",
      };
    if (prior && ["started", "unknown", "quarantined"].includes(prior.status))
      return {
        preview: "I can't safely retry that action until its outcome is reconciled.",
        structured: true,
        denialReason: "reconciliation-required",
      };
    if (prior?.status === "failed" && tool.idempotency === "none")
      return {
        preview: "That action failed and cannot be retried safely.",
        structured: true,
        denialReason: "non-idempotent-retry",
      };

    const request = this.permissions.create(
      tool,
      arguments_,
      preview,
      authorizationContext(context),
      prior?.idempotencyKey,
    );
    this.activeRequestId = request.requestId;
    this.activeInvocation = null;
    this.ledger.set(invocationHash, {
      requestId: request.requestId,
      invocationHash,
      idempotencyKey: request.idempotencyKey,
      toolName: tool.name,
      toolVersion: tool.version,
      status: "approved",
    });
    this.audit({
      kind: "permission_required",
      requestId: request.requestId,
      toolName: tool.name,
      toolVersion: tool.version,
      invocationHash,
      riskClass: tool.riskClass,
      reason: decision.reason,
    });
    return {
      requestId: request.requestId,
      preview,
      structured: true,
      approvalModality: decision.modality,
    };
  }

  approveActive(requestId?: string): AuthorizedVoiceToolInvocation {
    const active = this.permissions.getActive();
    if (!active || (requestId && active.requestId !== requestId))
      throw new BoundPermissionError("no-matching-active-request");
    const invocation = this.permissions.approve(
      active.requestId,
      authorizationContext(this.options.context()),
    );
    this.activeInvocation = invocation;
    this.activeRequestId = invocation.requestId;
    this.audit({
      kind: "approved",
      requestId: invocation.requestId,
      toolName: invocation.toolName,
      toolVersion: invocation.toolVersion,
      invocationHash: invocation.invocationHash,
    });
    return invocation;
  }

  declineActive(requestId?: string): boolean {
    const active = this.permissions.getActive();
    if (!active || (requestId && active.requestId !== requestId)) return false;
    const declined = this.permissions.decline(active.requestId);
    if (declined) {
      this.audit({ kind: "declined", requestId: active.requestId, toolName: active.toolName });
      this.activeInvocation = null;
      this.activeRequestId = null;
    }
    return declined;
  }

  invalidateActive(reason: string): void {
    this.permissions.invalidateActive(reason);
    if (this.activeInvocation) {
      const entry = this.ledger.get(this.activeInvocation.invocationHash);
      if (entry?.status === "started") {
        entry.status = "unknown";
        entry.reason = reason;
        entry.finishedAtMs = this.now();
        this.audit({
          kind: "unknown",
          requestId: entry.requestId,
          toolName: entry.toolName,
          invocationHash: entry.invocationHash,
          reason,
        });
      }
    }
    this.activeInvocation = null;
    this.activeRequestId = null;
  }

  authorizeHook(event: VoiceToolHookEvent): VoiceToolHookDecision {
    if (event.hookEventName !== "PreToolUse") {
      this.recordHookOutcome(event);
      return { allow: true, reason: "Outcome recorded" };
    }
    const invocation = this.activeInvocation;
    if (!invocation || invocation.requestId !== this.activeRequestId)
      return { allow: false, reason: "No active bound voice authorization" };
    try {
      const tool = this.options.registry.resolve(event.toolName, invocation.toolVersion);
      const arguments_ = this.options.registry.validate(tool, event.toolInput);
      const current = this.options.context();
      const hookContext = authorizationContext({
        ...current,
        sessionId: event.sessionId || "missing-hook-session",
      });
      this.permissions.consume(invocation, tool, arguments_, hookContext);
      const entry = this.requireLedger(invocation.invocationHash);
      entry.status = "started";
      entry.toolUseId = event.toolUseId;
      entry.startedAtMs = this.now();
      this.audit({
        kind: "started",
        requestId: entry.requestId,
        toolName: entry.toolName,
        toolVersion: entry.toolVersion,
        invocationHash: entry.invocationHash,
      });
      let updatedInput: Record<string, unknown> | undefined;
      if (tool.idempotency !== "none" && tool.idempotencyKeyField) {
        updatedInput = { ...arguments_, [tool.idempotencyKeyField]: invocation.idempotencyKey };
      }
      return { allow: true, reason: "Bound authorization consumed", updatedInput };
    } catch (error) {
      this.activeInvocation = null;
      this.activeRequestId = null;
      return {
        allow: false,
        reason: error instanceof Error ? error.message : "Authorization rejected",
      };
    }
  }

  recordHookOutcome(event: VoiceToolHookEvent): void {
    const entry = [...this.ledger.values()].find(
      (candidate) =>
        candidate.status === "started" &&
        (!event.toolUseId || candidate.toolUseId === event.toolUseId),
    );
    if (!entry) return;
    entry.finishedAtMs = this.now();
    if (event.hookEventName === "PostToolUse") {
      entry.status = "completed";
      this.audit({ kind: "completed", requestId: entry.requestId, toolName: entry.toolName });
    } else {
      // A connector error may occur after the remote side effect. Reconciliation
      // is mandatory; never blindly retry from a failure hook.
      entry.status = "unknown";
      entry.reason = "post-tool-failure-unknown-outcome";
      this.audit({
        kind: "unknown",
        requestId: entry.requestId,
        toolName: entry.toolName,
        reason: entry.reason,
      });
    }
  }

  completeAuthorized(requestId: string, brainSucceeded: boolean): void {
    const entry = [...this.ledger.values()].find((item) => item.requestId === requestId);
    if (!entry) return;
    if (entry.status === "approved") {
      entry.status = "failed";
      entry.reason = "authorized-tool-was-not-called";
    } else if (entry.status === "started") {
      entry.status = brainSucceeded ? "completed" : "unknown";
      entry.reason = brainSucceeded ? undefined : "brain-ended-after-tool-start";
    }
    entry.finishedAtMs ??= this.now();
    if (this.activeInvocation?.requestId === requestId) this.activeInvocation = null;
    if (this.activeRequestId === requestId) this.activeRequestId = null;
  }

  async executeAuthorized<T>(
    invocation: AuthorizedVoiceToolInvocation,
    executor: (
      input: AuthorizedVoiceToolInvocation & { signal: AbortSignal },
    ) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const tool = this.options.registry.resolve(invocation.toolName, invocation.toolVersion);
    const arguments_ = this.options.registry.validate(tool, invocation.arguments);
    this.permissions.consume(
      invocation,
      tool,
      arguments_,
      authorizationContext(this.options.context()),
    );
    const entry = this.requireLedger(invocation.invocationHash);
    entry.status = "started";
    entry.startedAtMs = this.now();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort("tool-timeout"), tool.timeoutMs);
    const onAbort = () => timeout.abort(signal.reason ?? "parent-abort");
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const output = await executor({ ...invocation, signal: timeout.signal });
      if (timeout.signal.aborted || entry.status !== "started") {
        entry.status = "quarantined";
        entry.reason = "result-after-interruption";
        entry.finishedAtMs = this.now();
        this.audit({ kind: "quarantined", requestId: entry.requestId, toolName: entry.toolName });
        throw new VoiceToolResultQuarantinedError();
      }
      const sanitized = sanitizeToolResult(output, tool.redactionPaths, this.maxResultBytes) as T;
      entry.status = "completed";
      entry.finishedAtMs = this.now();
      entry.resultHash = createHash("sha256").update(stableJson(sanitized)).digest("hex");
      this.audit({
        kind: "completed",
        requestId: entry.requestId,
        toolName: entry.toolName,
        elapsedMs: entry.startedAtMs ? entry.finishedAtMs - entry.startedAtMs : undefined,
      });
      return sanitized;
    } catch (error) {
      if (error instanceof VoiceToolResultQuarantinedError) throw error;
      const outcome =
        error instanceof VoiceToolExecutionError ? error.outcome : "unknown";
      entry.status = outcome === "not_applied" ? "failed" : "unknown";
      entry.reason = outcome;
      entry.finishedAtMs = this.now();
      this.audit({
        kind: entry.status === "failed" ? "failed" : "unknown",
        requestId: entry.requestId,
        toolName: entry.toolName,
        reason: outcome,
      });
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (this.activeInvocation?.requestId === invocation.requestId)
        this.activeInvocation = null;
      if (this.activeRequestId === invocation.requestId) this.activeRequestId = null;
    }
  }

  reconcile(invocationHash: string, outcome: "applied" | "not_applied"): boolean {
    const entry = this.ledger.get(invocationHash);
    if (!entry || !["unknown", "quarantined"].includes(entry.status)) return false;
    entry.status = outcome === "applied" ? "completed" : "failed";
    entry.reason = `reconciled-${outcome}`;
    entry.finishedAtMs = this.now();
    return true;
  }

  executionStatus(invocationHash: string): VoiceToolExecutionStatus | null {
    return this.ledger.get(invocationHash)?.status ?? null;
  }

  private requireLedger(invocationHash: string): ExecutionLedgerEntry {
    const entry = this.ledger.get(invocationHash);
    if (!entry) throw new Error("Authorized invocation ledger entry is missing");
    return entry;
  }

  private audit(event: VoiceToolAuditEvent): void {
    this.options.audit?.(event);
  }
}

export function sanitizeToolResult(
  value: unknown,
  redactionPaths: string[],
  maxBytes: number,
): unknown {
  const redactions = new Set(redactionPaths.map((path) => path.toLowerCase()));
  const secretKey = /(?:token|authorization|password|secret|api[_-]?key|cookie)/i;
  const sanitize = (input: unknown, path: string, depth: number): unknown => {
    if (depth > 8) return "[truncated]";
    if (typeof input === "string")
      return input
        .replace(/\[(?:confirm|tool|tone)[^\]]*\]/gi, "[untrusted-tag-removed]")
        .slice(0, 8_192);
    if (typeof input === "number" || typeof input === "boolean" || input === null) return input;
    if (Array.isArray(input)) return input.slice(0, 128).map((item, index) => sanitize(item, `${path}.${index}`, depth + 1));
    if (typeof input === "object" && input !== null) {
      const output: Record<string, unknown> = Object.create(null);
      for (const [key, child] of Object.entries(input as Record<string, unknown>).slice(0, 128)) {
        const childPath = path ? `${path}.${key}` : key;
        output[key] = secretKey.test(key) || redactions.has(childPath.toLowerCase())
          ? "[redacted]"
          : sanitize(child, childPath, depth + 1);
      }
      return output;
    }
    return String(input).slice(0, 1_024);
  };
  let output = sanitize(value, "", 0);
  let encoded = stableJson(output);
  if (Buffer.byteLength(encoded, "utf8") > maxBytes) {
    output = { truncated: true, sha256: createHash("sha256").update(encoded).digest("hex") };
    encoded = stableJson(output);
  }
  return output;
}

function authorizationContext(context: VoicePolicyContext): VoiceAuthorizationContext {
  return {
    principalId: context.principalId,
    sessionId: context.sessionId,
    turnId: context.turnId,
    generation: context.generation,
    profileRevision: context.profileRevision,
  };
}
