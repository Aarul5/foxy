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

/** Playback-only leniency: whisper mishears the wake phrase while Foxy's
 *  audio is playing ("hey foxy stop" → "I'm gonna help stop"), so any SHORT
 *  utterance containing a stop word counts. Long sentences stay ignored —
 *  someone nearby saying "…stop by the store…" must not cut Foxy off. */
const STOP_WORDS = ["stop", "cancel"];
const MAX_LENIENT_STOP_WORDS = 8;

function containsStopWord(text: string): boolean {
  const words = (text ?? "")
    .toLowerCase()
    .replace(/[^a-z ]+/g, " ")
    .split(" ")
    .filter(Boolean);
  return (
    words.length > 0 &&
    words.length <= MAX_LENIENT_STOP_WORDS &&
    words.some((w) => STOP_WORDS.includes(w))
  );
}

export function routeWakeTranscript(
  text: string,
  during: "idle" | "speaking",
  duplexMode: "full" | "command" | "half" = "command",
): WakeAction {
  const remainder = wakeRemainder(text);
  if (during === "speaking") {
    if (matchStop(text) || containsStopWord(text)) return { kind: "stop" };
    if (remainder === null) {
      const natural = text.trim();
      return duplexMode === "full" && natural
        ? { kind: "stop-then-ask", text: natural }
        : { kind: "ignore" };
    }
    return remainder
      ? { kind: "stop-then-ask", text: remainder }
      : { kind: "stop-then-mic" };
  }
  if (remainder === null) return { kind: "ignore" };
  return remainder ? { kind: "ask", text: remainder } : { kind: "wake" };
}
