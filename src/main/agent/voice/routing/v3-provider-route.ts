import { createHash } from "crypto";
import type {
  ProviderRouteKind,
  ProviderRoutePin,
} from "../../session-v3/commands";
import { canonicalSessionJson } from "../../session-v3/events";

export type ProviderDataClass = "public" | "internal" | "sensitive";

export interface V3ProviderRouteCandidate {
  providerId: string;
  profileId?: string;
  kind: ProviderRouteKind;
  locality: "local" | "cloud";
  policyAllowed: boolean;
  consented: boolean;
  available: boolean;
  healthy: boolean;
  streaming: boolean;
  cancellable: boolean;
  supportedDataClasses: ProviderDataClass[];
  priority?: number;
}

export interface V3ProviderRouteRequest {
  sessionId: string;
  scopeId: string;
  kind: ProviderRouteKind;
  preference: "local" | "cloud" | "auto";
  dataClass: ProviderDataClass;
  requireStreaming: boolean;
  requireCancellation: boolean;
  allowLocal: boolean;
  allowCloud: boolean;
  cloudConsented: boolean;
  candidates: V3ProviderRouteCandidate[];
}

export interface V3ProviderFallbackSafety {
  outputCommitted: boolean;
  sideEffectCommitted: boolean;
}

interface RouteScope {
  attempts: ProviderRoutePin[];
  visitedProviders: Set<string>;
  policyHash: string;
  outputCommitted: boolean;
  sideEffectCommitted: boolean;
}

/**
 * Deterministic, bounded route pinning. Fallback may narrow privacy (cloud to
 * local) but never widen a local route to cloud inside the same operation.
 */
export class V3ProviderRoutePlanner {
  private readonly scopes = new Map<string, RouteScope>();

  pin(request: V3ProviderRouteRequest): ProviderRoutePin {
    validateRequest(request);
    const key = scopeKey(request);
    const existing = this.scopes.get(key);
    if (existing?.attempts.length) {
      return { ...existing.attempts[existing.attempts.length - 1] };
    }
    const scope: RouteScope = {
      attempts: [],
      visitedProviders: new Set(),
      policyHash: hashPolicy(request),
      outputCommitted: false,
      sideEffectCommitted: false,
    };
    this.scopes.set(key, scope);
    return this.choose(request, scope, false);
  }

  fallback(
    request: V3ProviderRouteRequest,
    safety: V3ProviderFallbackSafety,
  ): ProviderRoutePin {
    validateRequest(request);
    const key = scopeKey(request);
    const scope = this.scopes.get(key);
    if (!scope?.attempts.length) {
      throw new Error("V3 provider fallback requires an initial route");
    }
    if (scope.policyHash !== hashPolicy(request)) {
      throw new Error("V3 provider fallback cannot change pinned policy");
    }
    if (
      safety.outputCommitted ||
      safety.sideEffectCommitted ||
      scope.outputCommitted ||
      scope.sideEffectCommitted
    ) {
      throw new Error("V3 provider route is immutable after observable commit");
    }
    if (scope.attempts.length >= 3) {
      throw new Error("V3 provider fallback budget exhausted");
    }
    return this.choose(request, scope, true);
  }

  markOutputCommitted(request: V3ProviderRouteRequest): void {
    const scope = this.scopes.get(scopeKey(request));
    if (!scope?.attempts.length) {
      throw new Error("Unknown V3 provider route scope");
    }
    scope.outputCommitted = true;
  }

  markSideEffectCommitted(request: V3ProviderRouteRequest): void {
    const scope = this.scopes.get(scopeKey(request));
    if (!scope?.attempts.length) {
      throw new Error("Unknown V3 provider route scope");
    }
    scope.sideEffectCommitted = true;
  }

  releaseSession(sessionId: string): void {
    for (const key of this.scopes.keys()) {
      if (key.startsWith(`${sessionId}:`)) this.scopes.delete(key);
    }
  }

  private choose(
    request: V3ProviderRouteRequest,
    scope: RouteScope,
    fallback: boolean,
  ): ProviderRoutePin {
    const previous = scope.attempts.at(-1);
    const eligible = request.candidates
      .filter((candidate) => candidate.kind === request.kind)
      .filter((candidate) => !scope.visitedProviders.has(candidate.providerId))
      .filter((candidate) => eligibleCandidate(candidate, request))
      .filter(
        (candidate) =>
          !fallback ||
          previous?.locality !== "local" ||
          candidate.locality === "local",
      )
      .sort(
        (left, right) =>
          routeScore(right, request) - routeScore(left, request) ||
          left.providerId.localeCompare(right.providerId),
      );
    const selected = eligible[0];
    if (!selected) throw new Error("No V3 provider route satisfies policy");
    const attempt = scope.attempts.length;
    const policyHash = hashPolicy(request);
    const pinKey = `${request.sessionId}:${request.scopeId}:${request.kind}:attempt-${attempt}`;
    const routeId = `route-${createHash("sha256")
      .update(
        canonicalSessionJson({
          pinKey,
          providerId: selected.providerId,
          profileId: selected.profileId ?? null,
          policyHash,
        }),
      )
      .digest("hex")
      .slice(0, 40)}`;
    const pin: ProviderRoutePin = {
      routeId,
      pinKey,
      kind: request.kind,
      providerId: selected.providerId,
      ...(selected.profileId ? { profileId: selected.profileId } : {}),
      locality: selected.locality,
      policyHash,
    };
    scope.attempts.push(pin);
    scope.visitedProviders.add(selected.providerId);
    return { ...pin };
  }
}

function eligibleCandidate(
  candidate: V3ProviderRouteCandidate,
  request: V3ProviderRouteRequest,
): boolean {
  if (
    !candidate.policyAllowed ||
    !candidate.available ||
    !candidate.healthy ||
    !candidate.supportedDataClasses.includes(request.dataClass) ||
    (request.requireStreaming && !candidate.streaming) ||
    (request.requireCancellation && !candidate.cancellable)
  ) {
    return false;
  }
  if (candidate.locality === "local") return request.allowLocal;
  return (
    request.allowCloud &&
    request.cloudConsented &&
    candidate.consented
  );
}

function routeScore(
  candidate: V3ProviderRouteCandidate,
  request: V3ProviderRouteRequest,
): number {
  let score = candidate.priority ?? 0;
  if (candidate.locality === request.preference) score += 1_000;
  else if (request.preference === "auto") {
    score += candidate.locality === "local" ? 1_000 : 500;
  }
  else score += 100;
  if (candidate.locality === "local") score += 50;
  if (candidate.streaming) score += 20;
  if (candidate.cancellable) score += 10;
  return score;
}

function scopeKey(request: V3ProviderRouteRequest): string {
  return `${request.sessionId}:${request.scopeId}:${request.kind}`;
}

function hashPolicy(request: V3ProviderRouteRequest): string {
  return createHash("sha256")
    .update(
      canonicalSessionJson({
        kind: request.kind,
        preference: request.preference,
        dataClass: request.dataClass,
        requireStreaming: request.requireStreaming,
        requireCancellation: request.requireCancellation,
        allowLocal: request.allowLocal,
        allowCloud: request.allowCloud,
        cloudConsented: request.cloudConsented,
      }),
    )
    .digest("hex");
}

function validateRequest(request: V3ProviderRouteRequest): void {
  if (
    !request ||
    !isId(request.sessionId) ||
    !isId(request.scopeId) ||
    !["asr", "model", "tts"].includes(request.kind) ||
    !["local", "cloud", "auto"].includes(request.preference) ||
    !["public", "internal", "sensitive"].includes(request.dataClass) ||
    typeof request.requireStreaming !== "boolean" ||
    typeof request.requireCancellation !== "boolean" ||
    typeof request.allowLocal !== "boolean" ||
    typeof request.allowCloud !== "boolean" ||
    typeof request.cloudConsented !== "boolean" ||
    !Array.isArray(request.candidates) ||
    request.candidates.length > 32 ||
    request.candidates.some(
      (candidate) =>
        !candidate ||
        !isId(candidate.providerId) ||
        (candidate.profileId !== undefined && !isId(candidate.profileId)) ||
        !["asr", "model", "tts"].includes(candidate.kind) ||
        (candidate.locality !== "local" &&
          candidate.locality !== "cloud") ||
        typeof candidate.policyAllowed !== "boolean" ||
        typeof candidate.consented !== "boolean" ||
        typeof candidate.available !== "boolean" ||
        typeof candidate.healthy !== "boolean" ||
        typeof candidate.streaming !== "boolean" ||
        typeof candidate.cancellable !== "boolean" ||
        !Array.isArray(candidate.supportedDataClasses) ||
        candidate.supportedDataClasses.some(
          (value) =>
            value !== "public" &&
            value !== "internal" &&
            value !== "sensitive",
        ) ||
        (candidate.priority !== undefined &&
          !Number.isFinite(candidate.priority)),
    )
  ) {
    throw new Error("Invalid V3 provider route request");
  }
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  );
}
