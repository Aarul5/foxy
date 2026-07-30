export const RESPONSE_TIMING_POLICY_VERSION = "foxy-response-timing-v1";

export type LocalAcknowledgementKind =
  | "started_read"
  | "started_work"
  | "waiting_for_result";

export interface LocalAcknowledgementCandidate {
  clipId: string;
  kind: LocalAcknowledgementKind;
  durationMs: number;
  text: string;
}

export interface ResponseTimingEvidence {
  effectCommitted: boolean;
  predictedMeaningfulAudioMs: number;
  realClauseQueued: boolean;
  recentClipIds: ReadonlyArray<string>;
  candidates: ReadonlyArray<LocalAcknowledgementCandidate>;
}

export interface ResponseTimingDecision {
  policyVersion: typeof RESPONSE_TIMING_POLICY_VERSION;
  firstMeaningfulAudioMetric: true;
  acknowledgement?: LocalAcknowledgementCandidate;
  reason: string;
}

const MIN_ACK_GUARD_MS = 250;
const MAX_LOCAL_ACK_MS = 1_500;
const SUCCESS_LANGUAGE =
  /\b(done|finished|completed|sent|deleted|updated|fixed|succeeded)\b/iu;

/**
 * Decides whether a truthful, varied local acknowledgement improves perceived
 * latency. Filler never substitutes for the first-meaningful-audio metric and
 * cannot claim completion.
 */
export function decideResponseTiming(
  evidence: ResponseTimingEvidence,
): ResponseTimingDecision {
  validateResponseTimingEvidence(evidence);
  const base = {
    policyVersion: RESPONSE_TIMING_POLICY_VERSION,
    firstMeaningfulAudioMetric: true as const,
  } satisfies Pick<
    ResponseTimingDecision,
    "policyVersion" | "firstMeaningfulAudioMetric"
  >;
  if (!evidence.effectCommitted) {
    return { ...base, reason: "effect_not_committed" };
  }
  if (evidence.realClauseQueued) {
    return { ...base, reason: "meaningful_clause_ready" };
  }
  const recent = new Set(evidence.recentClipIds.slice(-3));
  const eligible = evidence.candidates
    .filter(
      (candidate) =>
        candidate.durationMs <= MAX_LOCAL_ACK_MS &&
        evidence.predictedMeaningfulAudioMs >=
          candidate.durationMs + MIN_ACK_GUARD_MS &&
        !SUCCESS_LANGUAGE.test(candidate.text) &&
        !recent.has(candidate.clipId),
    )
    .sort(
      (left, right) =>
        left.durationMs - right.durationMs ||
        left.clipId.localeCompare(right.clipId),
    );
  if (eligible.length === 0) {
    return { ...base, reason: "no_truthful_latency_gain" };
  }
  return {
    ...base,
    acknowledgement: { ...eligible[0] },
    reason: "truthful_local_acknowledgement",
  };
}

function validateResponseTimingEvidence(
  evidence: ResponseTimingEvidence,
): void {
  if (
    !evidence ||
    typeof evidence.effectCommitted !== "boolean" ||
    !Number.isFinite(evidence.predictedMeaningfulAudioMs) ||
    evidence.predictedMeaningfulAudioMs < 0 ||
    evidence.predictedMeaningfulAudioMs > 120_000 ||
    typeof evidence.realClauseQueued !== "boolean" ||
    !Array.isArray(evidence.recentClipIds) ||
    evidence.recentClipIds.length > 32 ||
    evidence.recentClipIds.some((value) => !isId(value)) ||
    !Array.isArray(evidence.candidates) ||
    evidence.candidates.length > 32 ||
    evidence.candidates.some(
      (candidate) =>
        !candidate ||
        !isId(candidate.clipId) ||
        !["started_read", "started_work", "waiting_for_result"].includes(
          candidate.kind,
        ) ||
        !Number.isFinite(candidate.durationMs) ||
        candidate.durationMs <= 0 ||
        candidate.durationMs > 10_000 ||
        typeof candidate.text !== "string" ||
        candidate.text.length < 1 ||
        candidate.text.length > 240,
    )
  ) {
    throw new Error("Invalid response timing evidence");
  }
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  );
}
