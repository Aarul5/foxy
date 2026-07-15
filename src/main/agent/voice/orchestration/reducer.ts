import type { VoiceEvent } from "./events";
import type {
  VoiceDialogueState,
  VoiceDialogueStateName,
  VoiceTransitionRecord,
} from "./state";

export type VoiceEffect =
  | { type: "start_capture" }
  | { type: "stop_capture" }
  | { type: "start_model" }
  | { type: "start_tool" }
  | { type: "start_playback" }
  | { type: "open_follow_up" }
  | { type: "flush_playback" }
  | { type: "abort_generation"; generation: number }
  | { type: "drop_late_event"; eventId: string }
  | { type: "quarantine_tool_result"; eventId: string }
  | {
      type: "emit_state_changed";
      from: VoiceDialogueStateName;
      to: VoiceDialogueStateName;
    }
  | {
      type: "emit_state_violation";
      state: VoiceDialogueStateName;
      eventKind: string;
    };

export interface VoiceReducerResult {
  state: VoiceDialogueState;
  effects: VoiceEffect[];
  accepted: boolean;
}

const PASSIVE_EVENTS = new Set([
  "audio.frame_available",
  "audio.clipped",
  "audio.device_changed",
  "vad.speech_probability",
  "vad.endpoint_candidate",
  "transcript.partial",
  "transcript.stable",
  "model.started",
  "response.delta",
  "model.usage",
  "tool.proposed",
  "tool.authorized",
  "tool.progress",
  "tts.frame",
  "tts.completed",
  "playback.underrun",
  "playback.flushed",
  "voice.state_changed",
  "voice.state_violation",
]);

export function reduceVoiceEvent(
  state: VoiceDialogueState,
  event: VoiceEvent,
): VoiceReducerResult {
  if (
    event.sessionId !== state.sessionId ||
    event.generation < state.generation ||
    event.turnId < state.turnId
  ) {
    return {
      state,
      effects: [{ type: "drop_late_event", eventId: event.eventId }],
      accepted: false,
    };
  }

  if (
    (event.generation > state.generation || event.turnId > state.turnId) &&
    event.kind !== "turn.started"
  ) {
    return violation(state, event);
  }

  if (PASSIVE_EVENTS.has(event.kind)) return { state, effects: [], accepted: true };

  if (event.kind === "turn.cancelled") {
    if (state.value === "idle") return { state, effects: [], accepted: true };
    if (state.value === "interrupted") {
      // The interruption barrier already flushed and advanced generation.
      return transition(state, event, "idle", []);
    }
    return transition(state, event, "idle", [
      { type: "stop_capture" },
      { type: "flush_playback" },
      { type: "abort_generation", generation: state.generation },
    ]);
  }

  if (event.kind === "turn.interrupt_requested") {
    if (["listening", "thinking", "executing_tool", "speaking"].includes(state.value)) {
      return transition(state, event, "interrupted", [
        { type: "flush_playback" },
        { type: "abort_generation", generation: state.generation },
      ]);
    }
    return violation(state, event);
  }

  if (
    state.value === "interrupted" &&
    event.kind === "tool.completed" &&
    event.payload.cancellable === false
  ) {
    return {
      state,
      effects: [{ type: "quarantine_tool_result", eventId: event.eventId }],
      accepted: false,
    };
  }

  switch (state.value) {
    case "idle":
      if (event.kind === "turn.started" || event.kind === "vad.speech_started") {
        return transition(state, event, "listening", [{ type: "start_capture" }]);
      }
      break;
    case "listening":
      if (event.kind === "transcript.final") {
        return transition(state, event, "thinking", [
          { type: "stop_capture" },
          { type: "start_model" },
        ]);
      }
      if (
        event.kind === "audio.capture_failed" ||
        event.kind === "transcript.failed" ||
        event.kind === "vad.speech_ended"
      ) {
        return transition(state, event, "idle", [{ type: "stop_capture" }]);
      }
      break;
    case "thinking":
      if (event.kind === "tool.started" || event.kind === "tool.permission_required") {
        return transition(state, event, "executing_tool", [{ type: "start_tool" }]);
      }
      if (event.kind === "speech.segment_planned" || event.kind === "playback.started") {
        return transition(state, event, "speaking", [{ type: "start_playback" }]);
      }
      if (
        event.kind === "model.failed" ||
        (event.kind === "response.completed" && event.payload.hasSpeakableContent === false)
      ) {
        return transition(state, event, "idle", []);
      }
      if (event.kind === "response.completed") {
        return { state, effects: [], accepted: true };
      }
      break;
    case "executing_tool":
      if (event.kind === "tool.completed" || event.kind === "tool.failed") {
        return transition(state, event, "thinking", [{ type: "start_model" }]);
      }
      if (event.kind === "speech.segment_planned" || event.kind === "playback.started") {
        return transition(state, event, "speaking", [{ type: "start_playback" }]);
      }
      break;
    case "speaking":
      if (event.kind === "playback.completed") {
        if (event.payload.followUp === true) {
          return transition(state, event, "listening", [
            { type: "open_follow_up" },
            { type: "start_capture" },
          ]);
        }
        return transition(state, event, "idle", []);
      }
      break;
    case "interrupted":
      if (event.kind === "turn.started" || event.kind === "vad.speech_started") {
        return transition(state, event, "listening", [{ type: "start_capture" }]);
      }
      if (event.kind === "transcript.final") {
        return transition(state, event, "thinking", [{ type: "start_model" }]);
      }
      break;
  }
  return violation(state, event);
}

function transition(
  state: VoiceDialogueState,
  event: VoiceEvent,
  to: VoiceDialogueStateName,
  effects: VoiceEffect[],
): VoiceReducerResult {
  const record: VoiceTransitionRecord = {
    from: state.value,
    to,
    eventKind: event.kind,
    turnId: event.turnId,
    generation: event.generation,
    monotonicMs: event.monotonicMs,
  };
  return {
    state: {
      ...state,
      value: to,
      traceId: event.traceId,
      turnId: event.turnId,
      generation: event.generation,
      enteredAtMs: event.monotonicMs,
      history: [...state.history, record].slice(-64),
    },
    effects: [
      ...effects,
      { type: "emit_state_changed", from: state.value, to },
    ],
    accepted: true,
  };
}

function violation(
  state: VoiceDialogueState,
  event: VoiceEvent,
): VoiceReducerResult {
  const record: VoiceTransitionRecord = {
    from: state.value,
    to: "idle",
    eventKind: event.kind,
    turnId: event.turnId,
    generation: event.generation,
    monotonicMs: event.monotonicMs,
  };
  return {
    state: {
      ...state,
      value: "idle",
      enteredAtMs: event.monotonicMs,
      invalidTransitionCount: state.invalidTransitionCount + 1,
      history: [...state.history, record].slice(-64),
    },
    effects: [
      {
        type: "emit_state_violation",
        state: state.value,
        eventKind: event.kind,
      },
      { type: "abort_generation", generation: state.generation },
      { type: "flush_playback" },
    ],
    accepted: false,
  };
}
