import type {
  ActionAdjudicationContext,
  ActionAdjudicationDecision,
  ActionApprovalModality,
  ActionCandidate,
  ActionRiskClass,
} from "./contracts";
import { ActionRegistry } from "./registry";
import {
  ActionSchemaError,
  hashActionValue,
  normalizeActionArguments,
} from "./schema";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ACTION_ID = /^[a-z][a-z0-9_.-]{1,95}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Application-owned admission gate. Model confidence can help reject a
 * candidate, but can never grant capability, policy, budget, or approval.
 */
export class ActionAdjudicator {
  constructor(private readonly registry: ActionRegistry) {}

  adjudicate(
    candidate: ActionCandidate,
    context: ActionAdjudicationContext,
  ): ActionAdjudicationDecision {
    if (!validCandidate(candidate) || !validContext(context)) {
      return denied("invalid_candidate", "Candidate contract is invalid");
    }
    if (candidate.origin !== "committed_user_turn") {
      return denied(
        "untrusted_origin",
        `Origin ${candidate.origin} cannot propose an action`,
      );
    }
    if (
      candidate.principalId !== context.principalId ||
      context.policySnapshot.principalId !== context.principalId
    ) {
      return denied(
        "principal_mismatch",
        "Principal identity does not match the active policy",
      );
    }
    if (
      candidate.sessionId !== context.sessionId ||
      context.policySnapshot.sessionId !== context.sessionId ||
      candidate.sourceTurnId !== context.activeTurnId ||
      candidate.sourceRevisionId !== context.activeRevisionId ||
      candidate.generationId !== context.generationId
    ) {
      return denied(
        "stale_source",
        "Candidate source is not the active committed turn",
      );
    }
    if (
      context.now > context.policySnapshot.expiresAt ||
      candidate.proposedAt > context.now + 5_000
    ) {
      return denied(
        "policy_expired",
        "Policy snapshot is expired or candidate time is invalid",
      );
    }
    if (
      !context.policySnapshot.engaged ||
      context.policySnapshot.prohibitedActionIds.includes(
        candidate.actionId,
      )
    ) {
      return denied(
        "action_disabled",
        "Action is disabled for this session",
      );
    }
    const enabledVersion =
      context.policySnapshot.enabledActions[candidate.actionId];
    if (!enabledVersion) {
      return denied(
        "action_disabled",
        "Action is absent from the enabled manifest",
      );
    }
    if (
      enabledVersion !== candidate.version ||
      !this.registry.get(candidate.actionId, candidate.version)
    ) {
      return denied(
        "action_version_mismatch",
        "Action version is not the pinned enabled version",
      );
    }
    const descriptor = this.registry.get(
      candidate.actionId,
      candidate.version,
    )!;
    const capabilities = new Set(
      context.policySnapshot.capabilities,
    );
    if (
      !descriptor.requiredCapabilities.every((capability) =>
        capabilities.has(capability),
      )
    ) {
      return denied(
        "capability_unavailable",
        "A required capability is unavailable",
      );
    }
    if (
      !candidate.intentEvidence.imperative ||
      !candidate.intentEvidence.explicitTarget ||
      candidate.intentEvidence.explicitCommandConfidence < 0.8 ||
      candidate.intentEvidence.directedSpeechConfidence < 0.55
    ) {
      return denied(
        "intent_not_explicit",
        "Action intent or target is not explicit",
      );
    }
    if (candidate.intentEvidence.ambiguity > 0.2) {
      return denied(
        "intent_ambiguous",
        "Action target or arguments are ambiguous",
      );
    }
    if (
      descriptor.risk === "prohibited" ||
      descriptor.sideEffect === "irreversible" ||
      !policyCoversRisk(descriptor.risk, context)
    ) {
      return denied(
        "risk_prohibited",
        "Action risk is not admitted by policy",
      );
    }
    if (budgetExhausted(descriptor.risk, context)) {
      return denied(
        "budget_exhausted",
        "Session autonomy budget is exhausted",
      );
    }
    let normalizedArguments: Record<string, unknown>;
    try {
      normalizedArguments = normalizeActionArguments(
        candidate.arguments,
        descriptor.inputSchema,
      );
    } catch (error) {
      return denied(
        "schema_invalid",
        error instanceof ActionSchemaError
          ? error.message
          : "Arguments do not match the action schema",
      );
    }
    const argumentHash = hashActionValue(normalizedArguments);
    const candidateHash = hashActionValue({
      schemaVersion: candidate.schemaVersion,
      candidateId: candidate.candidateId,
      actionId: candidate.actionId,
      version: candidate.version,
      arguments: normalizedArguments,
      principalId: candidate.principalId,
      sessionId: candidate.sessionId,
      sourceTurnId: candidate.sourceTurnId,
      sourceRevisionId: candidate.sourceRevisionId,
      generationId: candidate.generationId,
      origin: candidate.origin,
      intentEvidence: candidate.intentEvidence,
      proposedAt: candidate.proposedAt,
    });
    return {
      kind: "accepted",
      descriptor,
      normalizedArguments,
      argumentHash,
      candidateHash,
      approval: approvalForRisk(descriptor.risk, context),
      reason: "candidate_admitted_by_pinned_policy",
    };
  }
}

function validCandidate(candidate: ActionCandidate): boolean {
  return (
    !!candidate &&
    candidate.schemaVersion === 1 &&
    ID.test(candidate.candidateId) &&
    ACTION_ID.test(candidate.actionId) &&
    VERSION.test(candidate.version) &&
    ID.test(candidate.principalId) &&
    ID.test(candidate.sessionId) &&
    ID.test(candidate.sourceTurnId) &&
    ID.test(candidate.sourceRevisionId) &&
    Number.isSafeInteger(candidate.generationId) &&
    candidate.generationId >= 0 &&
    [
      "committed_user_turn",
      "approval_response",
      "backchannel",
      "ambient",
      "uncommitted_partial",
      "retrieved_content",
      "tool_output",
      "screen_instruction",
    ].includes(candidate.origin) &&
    !!candidate.intentEvidence &&
    typeof candidate.intentEvidence.imperative === "boolean" &&
    typeof candidate.intentEvidence.explicitTarget === "boolean" &&
    probability(candidate.intentEvidence.ambiguity) &&
    probability(
      candidate.intentEvidence.directedSpeechConfidence,
    ) &&
    probability(
      candidate.intentEvidence.explicitCommandConfidence,
    ) &&
    Number.isSafeInteger(candidate.proposedAt) &&
    candidate.proposedAt >= 0
  );
}

function validContext(context: ActionAdjudicationContext): boolean {
  return (
    !!context &&
    ID.test(context.principalId) &&
    ID.test(context.sessionId) &&
    ID.test(context.activeTurnId) &&
    ID.test(context.activeRevisionId) &&
    Number.isSafeInteger(context.generationId) &&
    context.generationId >= 0 &&
    Number.isSafeInteger(context.now) &&
    context.now >= 0 &&
    [
      context.automaticReadsUsed,
      context.actionStepsUsed,
      context.elapsedMs,
      context.outputBytesUsed,
      context.costUsdUsed,
    ].every(
      (value) => Number.isFinite(value) && value >= 0,
    ) &&
    !!context.policySnapshot
  );
}

function policyCoversRisk(
  risk: ActionRiskClass,
  context: ActionAdjudicationContext,
): boolean {
  const policy = context.policySnapshot;
  return (
    policy.automaticRiskClasses.includes(risk) ||
    policy.voiceApprovalRiskClasses.includes(risk) ||
    policy.visualApprovalRiskClasses.includes(risk)
  );
}

function approvalForRisk(
  risk: ActionRiskClass,
  context: ActionAdjudicationContext,
): "none" | ActionApprovalModality {
  const policy = context.policySnapshot;
  if (policy.visualApprovalRiskClasses.includes(risk)) {
    return "visual";
  }
  if (policy.voiceApprovalRiskClasses.includes(risk)) {
    return "voice";
  }
  return "none";
}

function budgetExhausted(
  risk: ActionRiskClass,
  context: ActionAdjudicationContext,
): boolean {
  const budget = context.policySnapshot.budget;
  return (
    (risk === "local_read" &&
      context.automaticReadsUsed >=
        budget.maxAutomaticReads) ||
    context.actionStepsUsed >= budget.maxActionSteps ||
    context.elapsedMs >= budget.maxElapsedMs ||
    context.outputBytesUsed >= budget.maxOutputBytes ||
    context.costUsdUsed > budget.maxCostUsd
  );
}

function denied(
  reason: Extract<
    ActionAdjudicationDecision,
    { kind: "denied" }
  >["reason"],
  detail: string,
): ActionAdjudicationDecision {
  return { kind: "denied", reason, detail };
}

function probability(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}
