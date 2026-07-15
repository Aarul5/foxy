export const VOICE_DIALOGUE_STATES = [
  "idle",
  "listening",
  "thinking",
  "executing_tool",
  "speaking",
  "interrupted",
] as const;

export type VoiceDialogueStateName = (typeof VOICE_DIALOGUE_STATES)[number];

export interface VoiceTransitionRecord {
  from: VoiceDialogueStateName;
  to: VoiceDialogueStateName;
  eventKind: string;
  turnId: number;
  generation: number;
  monotonicMs: number;
}

export interface VoiceDialogueState {
  value: VoiceDialogueStateName;
  sessionId: string;
  traceId: string;
  turnId: number;
  generation: number;
  enteredAtMs: number;
  invalidTransitionCount: number;
  history: VoiceTransitionRecord[];
}

export function initialVoiceDialogueState(
  sessionId: string,
  traceId = "idle",
  monotonicMs = 0,
): VoiceDialogueState {
  return {
    value: "idle",
    sessionId,
    traceId,
    turnId: 0,
    generation: 0,
    enteredAtMs: monotonicMs,
    invalidTransitionCount: 0,
    history: [],
  };
}
