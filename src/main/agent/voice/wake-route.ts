import { matchStop } from "./intents";
import { wakeRemainder } from "./wake-matcher";

// Pure routing for a transcribed wake window, given what the renderer was
// doing when it was captured. During playback only whole-utterance commands
// act — Foxy's own voice through the speakers can't match them (echo safety).

export type WakeAction =
  | { kind: "ignore" }
  | { kind: "wake" } // ack + open mic
  | { kind: "ask"; text: string } // ride-along question
  | { kind: "stop" } // cut playback / abort turn
  | { kind: "stop-then-mic" } // barge-in: shut up and listen
  | { kind: "stop-then-ask"; text: string }; // barge-in correction

export function routeWakeTranscript(
  text: string,
  during: "idle" | "speaking",
): WakeAction {
  const remainder = wakeRemainder(text);
  if (during === "speaking") {
    if (matchStop(text)) return { kind: "stop" };
    if (remainder === null) return { kind: "ignore" };
    return remainder
      ? { kind: "stop-then-ask", text: remainder }
      : { kind: "stop-then-mic" };
  }
  if (remainder === null) return { kind: "ignore" };
  return remainder ? { kind: "ask", text: remainder } : { kind: "wake" };
}
