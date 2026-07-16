import type {
  ProviderPreference,
} from "../../../../shared/voice-provider-settings";
import type {
  VoiceProviderCapabilities,
  VoiceProviderHealthState,
  VoiceProviderKind,
} from "./types";
import type { ProviderCircuitState } from "./provider-registry";

export interface VoiceProviderCandidate {
  providerId: string;
  profileId?: string;
  capabilities: VoiceProviderCapabilities;
  runtimeState: "not-installed" | "installed" | "loading" | "warm" | "failed";
  circuitState: ProviderCircuitState;
  healthState?: VoiceProviderHealthState;
  credentialValid: boolean;
  policyAllowed: boolean;
  dataClassConsented: boolean;
  offlineAvailable: boolean;
  recentLatencyMs?: number;
  recentErrorRate?: number;
  estimatedCostMicros?: number;
}

export interface VoiceProviderSelectionInput {
  sessionId: string;
  turnId: number;
  generation: number;
  kind: VoiceProviderKind;
  preference: ProviderPreference;
  language?: string;
  requireStreaming?: boolean;
  requireCancellation?: boolean;
  networkOnline: boolean;
  deviceLoad: number;
  allowAutomaticLocalFallback: boolean;
  allowAutomaticCloudFallback: boolean;
  candidates: VoiceProviderCandidate[];
}

export interface VoiceProviderCandidateScore {
  providerId: string;
  eligible: boolean;
  score: number;
  reasons: string[];
}

export interface VoiceProviderSelection {
  pinKey: string;
  providerId: string;
  profileId?: string;
  locality: "local" | "cloud";
  score: number;
  reason: string;
  candidates: VoiceProviderCandidateScore[];
  pinned: boolean;
}

export class VoiceProviderSelectionError extends Error {
  readonly code = "VOICE_PROVIDER_SELECTION_FAILED";

  constructor(readonly candidates: VoiceProviderCandidateScore[]) {
    super("No voice provider satisfies the active privacy and capability policy");
    this.name = "VoiceProviderSelectionError";
  }
}

/** Deterministic selector. A result cannot change within one turn/generation. */
export class VoiceProviderSelector {
  private readonly pins = new Map<string, VoiceProviderSelection>();
  private readonly maxPins = 128;

  select(input: VoiceProviderSelectionInput): VoiceProviderSelection {
    const pinKey = `${input.sessionId}:${input.turnId}:${input.generation}:${input.kind}`;
    const existing = this.pins.get(pinKey);
    if (existing) return { ...existing, candidates: cloneScores(existing.candidates), pinned: true };

    const scores = input.candidates
      .filter((candidate) => candidate.capabilities.kind === input.kind)
      .map((candidate) => scoreCandidate(candidate, input));
    const eligible = scores
      .filter((candidate) => candidate.eligible)
      .sort((a, b) => b.score - a.score || a.providerId.localeCompare(b.providerId));
    if (!eligible.length) throw new VoiceProviderSelectionError(scores);
    const winnerScore = eligible[0];
    const winner = input.candidates.find(
      (candidate) => candidate.providerId === winnerScore.providerId,
    )!;
    const selection: VoiceProviderSelection = {
      pinKey,
      providerId: winner.providerId,
      profileId: winner.profileId,
      locality: winner.capabilities.locality,
      score: winnerScore.score,
      reason: winnerScore.reasons.join("; "),
      candidates: cloneScores(scores),
      pinned: false,
    };
    this.pins.set(pinKey, selection);
    if (this.pins.size > this.maxPins) {
      const oldest = this.pins.keys().next().value as string | undefined;
      if (oldest) this.pins.delete(oldest);
    }
    return { ...selection, candidates: cloneScores(selection.candidates) };
  }

  releaseSession(sessionId: string): void {
    for (const key of this.pins.keys()) {
      if (key.startsWith(`${sessionId}:`)) this.pins.delete(key);
    }
  }

  clear(): void {
    this.pins.clear();
  }

  pinCount(): number {
    return this.pins.size;
  }
}

function scoreCandidate(
  candidate: VoiceProviderCandidate,
  input: VoiceProviderSelectionInput,
): VoiceProviderCandidateScore {
  const reasons: string[] = [];
  const deny = (reason: string): VoiceProviderCandidateScore => ({
    providerId: candidate.providerId,
    eligible: false,
    score: Number.NEGATIVE_INFINITY,
    reasons: [...reasons, reason],
  });
  if (!candidate.policyAllowed) return deny("blocked by enterprise/user policy");
  if (candidate.capabilities.locality === "cloud") {
    if (!candidate.dataClassConsented) return deny("cloud data-class consent missing");
    if (!candidate.credentialValid) return deny("credential profile invalid");
    if (!input.networkOnline) return deny("network offline");
    if (input.preference === "local") return deny("explicit local preference");
    if (input.preference === "auto" && !input.allowAutomaticCloudFallback)
      return deny("automatic cloud selection disabled");
  } else {
    if (!candidate.offlineAvailable) return deny("local provider not installed");
    if (input.preference === "cloud" && !input.allowAutomaticLocalFallback)
      return deny("automatic local fallback disabled");
  }
  if (input.requireStreaming && !candidate.capabilities.streaming)
    return deny("streaming capability required");
  if (input.requireCancellation && !candidate.capabilities.cancellable)
    return deny("cancellation capability required");
  if (
    input.language &&
    !candidate.capabilities.languages.some(
      (language) =>
        language === "multilingual" ||
        language.toLowerCase() === input.language!.toLowerCase() ||
        language.split("-")[0].toLowerCase() === input.language!.split("-")[0].toLowerCase(),
    )
  ) {
    return deny("language unsupported");
  }
  if (candidate.circuitState !== "closed") return deny(`circuit ${candidate.circuitState}`);
  if (
    candidate.healthState === "authentication-required" ||
    candidate.healthState === "rate-limited" ||
    candidate.healthState === "unavailable"
  ) {
    return deny(`health ${candidate.healthState}`);
  }
  if (candidate.runtimeState === "failed" || candidate.runtimeState === "loading")
    return deny(`runtime ${candidate.runtimeState}`);

  let score = 0;
  if (candidate.capabilities.locality === input.preference) {
    score += 1_000;
    reasons.push(`explicit ${input.preference} preference`);
  } else if (input.preference === "auto") {
    score += 400;
    reasons.push("automatic policy eligible");
  } else {
    score += 100;
    reasons.push("safe fallback");
  }
  score += candidate.capabilities.streaming ? 80 : 0;
  score += candidate.capabilities.cancellable ? 40 : 0;
  score += candidate.healthState === "healthy" ? 160 : candidate.healthState === "degraded" ? 30 : 80;
  score += candidate.runtimeState === "warm" ? 100 : candidate.runtimeState === "installed" ? 30 : 0;
  if (candidate.capabilities.locality === "local") {
    score -= clamp01(input.deviceLoad) * 240;
    reasons.push(`device load ${clamp01(input.deviceLoad).toFixed(2)}`);
  } else {
    score -= 20;
  }
  const latency = Math.max(0, candidate.recentLatencyMs ?? 500);
  score += Math.max(-120, 180 - latency / 5);
  score -= clamp01(candidate.recentErrorRate ?? 0) * 400;
  score -= Math.max(0, candidate.estimatedCostMicros ?? 0) / 1_000;
  reasons.push(`latency ${Math.round(latency)}ms`);
  reasons.push(`error rate ${clamp01(candidate.recentErrorRate ?? 0).toFixed(2)}`);
  return {
    providerId: candidate.providerId,
    eligible: true,
    score: Math.round(score * 100) / 100,
    reasons,
  };
}

function cloneScores(scores: VoiceProviderCandidateScore[]): VoiceProviderCandidateScore[] {
  return scores.map((score) => ({ ...score, reasons: [...score.reasons] }));
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
}
