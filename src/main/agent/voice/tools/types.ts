export type VoiceToolRiskClass =
  | "local_read"
  | "external_read"
  | "sensitive_read"
  | "reversible_write"
  | "destructive"
  | "prohibited";

export type VoiceToolSensitivity =
  | "public"
  | "internal"
  | "private"
  | "restricted";

export type VoiceToolSemantics = "read" | "write" | "destructive";
export type VoiceToolIdempotency = "none" | "supported" | "required";

export interface VoiceJsonSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, VoiceJsonSchema>;
  additionalProperties?: boolean | VoiceJsonSchema;
  items?: VoiceJsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  maxProperties?: number;
}

export interface VoiceToolRegistration {
  name: string;
  version: string;
  inputSchema: VoiceJsonSchema;
  outputSchema?: VoiceJsonSchema;
  connector: string;
  requiredAccount?: string;
  riskClass: VoiceToolRiskClass;
  sensitivity: VoiceToolSensitivity;
  semantics: VoiceToolSemantics;
  idempotency: VoiceToolIdempotency;
  idempotencyKeyField?: string;
  timeoutMs: number;
  cancellable: boolean;
  redactionPaths: string[];
  buildPreview: (arguments_: Record<string, unknown>) => string;
}

export interface VoiceAuthorizationContext {
  principalId: string;
  sessionId: string;
  turnId: number;
  generation: number;
  profileRevision: string;
}

export interface VoicePolicyContext extends VoiceAuthorizationContext {
  connectorEnabled: boolean;
  allowExternalReads: boolean;
  allowSensitiveReads: boolean;
  allowVoiceWrites: boolean;
  allowDestructive: boolean;
  visualReviewSatisfied: boolean;
  prohibitedTools?: ReadonlySet<string>;
}

export type VoicePolicyDecision =
  | { kind: "allow"; reason: string }
  | { kind: "require_approval"; reason: string; modality: "voice" | "visual" }
  | { kind: "deny"; reason: string };

export interface StructuredVoiceToolProposal {
  tool: string;
  version?: string;
  arguments: Record<string, unknown>;
}

export interface VoiceToolProposalDisplay {
  requestId?: string;
  preview: string;
  structured: boolean;
  approvalModality?: "voice" | "visual";
  denialReason?: string;
}

/** Internal authorization object. The nonce is never placed in model text. */
export interface AuthorizedVoiceToolInvocation {
  requestId: string;
  toolName: string;
  toolVersion: string;
  arguments: Record<string, unknown>;
  preview: string;
  invocationHash: string;
  authorizationNonce: string;
  idempotencyKey: string;
  expiresAtMs: number;
}

export interface VoiceToolAuditEvent {
  kind:
    | "proposed"
    | "denied"
    | "permission_required"
    | "approved"
    | "declined"
    | "expired"
    | "started"
    | "completed"
    | "failed"
    | "unknown"
    | "quarantined";
  requestId?: string;
  toolName?: string;
  toolVersion?: string;
  invocationHash?: string;
  riskClass?: VoiceToolRiskClass;
  reason?: string;
  elapsedMs?: number;
}
