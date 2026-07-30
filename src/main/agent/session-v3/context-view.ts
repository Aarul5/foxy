import type { SessionProjection } from "./state";

export interface V3ContextAssistantItem {
  turnId: string;
  generationId: number;
  utteranceId: string;
  contentRef: string | null;
  heardTextEnd: number;
  textLength: number;
  status: "heard" | "interrupted" | "unheard";
  confidence: "device_ack" | "scheduler_estimate" | "unknown";
  reason: string;
}

export interface V3ContextView {
  sessionId: string;
  throughOffset: number;
  currentUserTurn:
    | null
    | {
        turnId: string;
        contentRef: string;
      };
  assistantItems: V3ContextAssistantItem[];
}

/**
 * Canonical provider context projection. Generated-but-unheard references are
 * deliberately excluded; interrupted turns expose only the reconciled heard
 * prefix reference.
 */
export function buildV3ContextView(
  state: SessionProjection,
  maxAssistantItems = 24,
): V3ContextView {
  const limit = Math.max(0, Math.min(100, Math.floor(maxAssistantItems)));
  const assistantItems = Object.values(state.assistantHistory)
    .sort(
      (left, right) =>
        left.generationId - right.generationId ||
        left.utteranceId.localeCompare(right.utteranceId),
    )
    .slice(-limit)
    .map((item) => ({
      turnId: item.turnId,
      generationId: item.generationId,
      utteranceId: item.utteranceId,
      contentRef: item.heardPrefixRef,
      heardTextEnd: item.heardTextEnd,
      textLength: item.textLength,
      status: item.status,
      confidence: item.confidence,
      reason: item.reason,
    }));
  return {
    sessionId: state.sessionId,
    throughOffset: state.lastOffset,
    currentUserTurn:
      state.turn.activeTurnId && state.turn.contentRef
        ? {
            turnId: state.turn.activeTurnId,
            contentRef: state.turn.contentRef,
          }
        : null,
    assistantItems,
  };
}
