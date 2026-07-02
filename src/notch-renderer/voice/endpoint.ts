// Silence auto-endpoint for a recording turn: after enough speech has been
// heard, a sustained silence run means "the user finished — send it". Pure
// math over per-frame RMS; the Recorder computes RMS, the controller acts.

export interface EndpointConfig {
  /** RMS at/above which a frame counts as speech. */
  speechRms: number;
  /** Total speech required before silence can end the turn. */
  minSpeechMs: number;
  /** Continuous silence run that ends the turn. */
  silenceMs: number;
  /** Hard cap — send regardless (mirrors max useful utterance length). */
  maxTurnMs: number;
}

export const DEFAULT_ENDPOINT: EndpointConfig = {
  speechRms: 0.015,
  minSpeechMs: 600,
  silenceMs: 900,
  maxTurnMs: 15000,
};

export type EndpointVerdict = "continue" | "send";

export class EndpointDetector {
  private speechMs = 0;
  private silenceRunMs = 0;
  private totalMs = 0;

  constructor(private readonly cfg: EndpointConfig = DEFAULT_ENDPOINT) {}

  feed(rms: number, frameMs: number): EndpointVerdict {
    this.totalMs += frameMs;
    if (rms >= this.cfg.speechRms) {
      this.speechMs += frameMs;
      this.silenceRunMs = 0;
    } else if (this.speechMs > 0) {
      this.silenceRunMs += frameMs;
    }
    if (this.totalMs >= this.cfg.maxTurnMs) return "send";
    if (
      this.speechMs >= this.cfg.minSpeechMs &&
      this.silenceRunMs >= this.cfg.silenceMs
    ) {
      return "send";
    }
    return "continue";
  }
}
