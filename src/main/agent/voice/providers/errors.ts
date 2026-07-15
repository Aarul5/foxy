import type { VoiceProviderKind } from "./types";

export const VOICE_PROVIDER_ERROR_CATEGORIES = [
  "configuration",
  "authentication",
  "unsupported-capability",
  "network",
  "offline",
  "rate-limit",
  "quota",
  "timeout",
  "provider",
  "server",
  "local-model",
  "local-resource",
  "cancelled",
  "protocol",
  "invalid-response",
] as const;

export type VoiceProviderErrorCategory =
  (typeof VOICE_PROVIDER_ERROR_CATEGORIES)[number];

export interface VoiceProviderErrorOptions {
  providerId: string;
  kind: VoiceProviderKind;
  category: VoiceProviderErrorCategory;
  message: string;
  retryable?: boolean;
  retryAfterMs?: number;
  statusCode?: number;
  cause?: unknown;
}

/** Provider-neutral failure. It intentionally excludes response bodies. */
export class VoiceProviderError extends Error {
  readonly providerId: string;
  readonly kind: VoiceProviderKind;
  readonly category: VoiceProviderErrorCategory;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly statusCode?: number;

  constructor(options: VoiceProviderErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = "VoiceProviderError";
    this.providerId = options.providerId;
    this.kind = options.kind;
    this.category = options.category;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs;
    this.statusCode = options.statusCode;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      providerId: this.providerId,
      kind: this.kind,
      category: this.category,
      message: this.message,
      retryable: this.retryable,
      retryAfterMs: this.retryAfterMs,
      statusCode: this.statusCode,
    };
  }
}

export function cancelledProviderError(
  providerId: string,
  kind: VoiceProviderKind,
): VoiceProviderError {
  return new VoiceProviderError({
    providerId,
    kind,
    category: "cancelled",
    message: `${kind.toUpperCase()} operation cancelled`,
  });
}

export function asVoiceProviderError(
  error: unknown,
  providerId: string,
  kind: VoiceProviderKind,
): VoiceProviderError {
  if (error instanceof VoiceProviderError) return error;
  return new VoiceProviderError({
    providerId,
    kind,
    category: "provider",
    message: `${kind.toUpperCase()} provider failed`,
    retryable: true,
    cause: error,
  });
}
