// RMS gate for the always-on wake listener: detect a speech burst that either
// ends in a short dip (word boundary) or runs long enough, then say "snapshot"
// — the listener ships its ring buffer to main for wake matching. A cooldown
// stops chatty rooms from hammering the transcriber. Pure.

export interface WakeGateConfig {
  speechRms: number;
  minBurstMs: number;
  dipMs: number;
  maxBurstMs: number;
  cooldownMs: number;
}

export const DEFAULT_WAKE_GATE: WakeGateConfig = {
  speechRms: 0.015,
  minBurstMs: 350,
  dipMs: 250,
  maxBurstMs: 1200,
  cooldownMs: 2000,
};

export type GateVerdict = "idle" | "snapshot";

export class WakeGate {
  private burstMs = 0;
  private dipMs = 0;
  private clock = 0;
  private cooldownUntil = 0;

  constructor(private readonly cfg: WakeGateConfig = DEFAULT_WAKE_GATE) {}

  feed(rms: number, frameMs: number): GateVerdict {
    this.clock += frameMs;
    if (this.clock < this.cooldownUntil) {
      this.burstMs = 0;
      this.dipMs = 0;
      return "idle";
    }
    if (rms >= this.cfg.speechRms) {
      this.burstMs += frameMs;
      this.dipMs = 0;
      if (this.burstMs >= this.cfg.maxBurstMs) return this.fire();
    } else if (this.burstMs > 0) {
      this.dipMs += frameMs;
      if (this.dipMs >= this.cfg.dipMs) {
        const wasEnough = this.burstMs >= this.cfg.minBurstMs;
        this.burstMs = 0;
        this.dipMs = 0;
        if (wasEnough) return this.fire();
      }
    }
    return "idle";
  }

  private fire(): GateVerdict {
    this.burstMs = 0;
    this.dipMs = 0;
    this.cooldownUntil = this.clock + this.cfg.cooldownMs;
    return "snapshot";
  }
}
