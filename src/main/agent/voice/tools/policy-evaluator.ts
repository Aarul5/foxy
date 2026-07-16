import type {
  VoicePolicyContext,
  VoicePolicyDecision,
  VoiceToolRegistration,
} from "./types";

/** Application-owned policy. Model text and tool output are never inputs. */
export class VoiceToolPolicyEvaluator {
  evaluate(
    tool: VoiceToolRegistration,
    context: VoicePolicyContext,
  ): VoicePolicyDecision {
    if (context.prohibitedTools?.has(tool.name))
      return { kind: "deny", reason: "Tool is disabled by policy" };
    if (tool.riskClass === "prohibited" || tool.semantics === "destructive" && !context.allowDestructive)
      return { kind: "deny", reason: "Tool class is prohibited for this profile" };
    if (tool.connector !== "local" && !context.connectorEnabled)
      return { kind: "deny", reason: "Connector is not enabled" };

    switch (tool.riskClass) {
      case "local_read":
        return { kind: "allow", reason: "Local read is allowed" };
      case "external_read":
        return context.allowExternalReads
          ? { kind: "allow", reason: "External read consent is active" }
          : { kind: "deny", reason: "External reads are disabled" };
      case "sensitive_read":
        return context.allowSensitiveReads
          ? { kind: "allow", reason: "Sensitive read consent is active" }
          : {
              kind: "require_approval",
              reason: "Sensitive data requires scoped approval",
              modality: "visual",
            };
      case "reversible_write":
        return context.allowVoiceWrites
          ? {
              kind: "require_approval",
              reason: "External write requires exact spoken approval",
              modality: "voice",
            }
          : { kind: "deny", reason: "Voice writes are disabled" };
      case "destructive":
        return context.allowDestructive && context.visualReviewSatisfied
          ? {
              kind: "require_approval",
              reason: "Destructive action requires visual approval",
              modality: "visual",
            }
          : { kind: "deny", reason: "Visual review is required" };
      default:
        return { kind: "deny", reason: "Tool class is prohibited" };
    }
  }
}
