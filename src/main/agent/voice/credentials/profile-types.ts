import type { VoiceProviderKind } from "../providers/types";
export type CredentialProviderKind = VoiceProviderKind | "llm";

export type VoiceCredentialValidationStatus =
  | "untested"
  | "valid"
  | "invalid";

export type VoiceCredentialValidationReason =
  | "authentication"
  | "network"
  | "configuration"
  | "provider";

export interface VoiceCredentialProfileMetadata {
  profileId: string;
  providerId: string;
  kinds: CredentialProviderKind[];
  label: string;
  endpoint?: string;
  region?: string;
  configured: true;
  credentialRevision: number;
  validationStatus: VoiceCredentialValidationStatus;
  validationReason?: VoiceCredentialValidationReason;
  lastValidatedAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CreateVoiceCredentialProfileInput {
  providerId: string;
  kinds: CredentialProviderKind[];
  label: string;
  endpoint?: string;
  region?: string;
  credential: string;
}

export interface UpdateVoiceCredentialProfileInput {
  kinds?: CredentialProviderKind[];
  label?: string;
  endpoint?: string | null;
  region?: string | null;
}

export interface VoiceCredentialValidationResult {
  ok: boolean;
  reason?: VoiceCredentialValidationReason;
}

export type VoiceCredentialValidator = (
  profile: VoiceCredentialProfileMetadata,
  credential: string,
  signal: AbortSignal,
) => Promise<VoiceCredentialValidationResult>;
