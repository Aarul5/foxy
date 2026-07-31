import type { LogicalCaptureFrame } from "./audio-frame";

export type DuplexMode = "full" | "command" | "half";

export interface DuplexRenderReference {
  turnId: number;
  generation: number;
  startAtMs: number;
  durationMs: number;
  rms: number;
}

export interface DuplexMetrics {
  mode: DuplexMode;
  samples: number;
  correlation: number;
  residualEchoProbability: number;
  erleProxyDb: number;
  clippingRate: number;
  headset: boolean;
  echoCancellation: boolean;
  ducked: boolean;
}

export interface DuplexGovernorOptions {
  naturalBargeInEnabled: () => boolean;
  semanticAuthorityEnabled?: () => boolean;
  now?: () => number;
  onModeChange?: (mode: DuplexMode, reason: string) => void;
  onDuck?: (ducked: boolean) => void;
  onCandidate?: (evidence: {
    nearEndFrames: number;
    metrics: DuplexMetrics;
  }) => void;
  onAccept?: () => void;
  minQualificationSamples?: number;
  duckFrames?: number;
  acceptFrames?: number;
}

/**
 * Conservative envelope-based duplex governor. Chromium AEC remains primary;
 * this layer measures whether speaker-energy leakage is present and permits
 * arbitrary interruption only for an explicitly enabled, qualified session.
 */
export class DuplexGovernor {
  private readonly now: () => number;
  private readonly references: DuplexRenderReference[] = [];
  private readonly pairs: Array<{ render: number; mic: number; clipped: boolean }> = [];
  private mode: DuplexMode = "command";
  private headset = false;
  private echoCancellation = true;
  private ducked = false;
  private nearEndFrames = 0;
  private acceptedPending = false;
  private candidateNotified = false;
  private acceptedAtMs = 0;
  private noiseFloor = 0.004;
  private promotionBlockedUntilMs = 0;
  private lastMetrics: DuplexMetrics;

  constructor(private readonly options: DuplexGovernorOptions) {
    this.now = options.now ?? Date.now;
    this.lastMetrics = this.computeMetrics();
  }

  observeRenderReference(value: DuplexRenderReference): void {
    if (
      !Number.isFinite(value.startAtMs) ||
      !Number.isFinite(value.durationMs) ||
      value.durationMs <= 0 ||
      !Number.isFinite(value.rms) ||
      value.rms < 0
    ) return;
    this.references.push({ ...value });
    if (this.references.length > 128) this.references.splice(0, this.references.length - 128);
  }

  observeDevice(input: { echoCancellation?: boolean; headset?: boolean; changed?: boolean }): void {
    if (typeof input.echoCancellation === "boolean") this.echoCancellation = input.echoCancellation;
    if (typeof input.headset === "boolean") this.headset = input.headset;
    if (input.changed) {
      this.pairs.length = 0;
      this.promotionBlockedUntilMs = this.now() + 5_000;
      this.demote(this.echoCancellation ? "command" : "half", "device-changed");
    } else if (!this.echoCancellation) {
      this.demote("half", "echo-cancellation-unavailable");
    }
    this.lastMetrics = this.computeMetrics();
  }

  observeMicFrame(frame: Pick<LogicalCaptureFrame, "rms" | "clippedSamples">): DuplexMetrics {
    const now = this.now();
    this.pruneReferences(now);
    const render = this.renderEnergyAt(now);
    const mic = Math.max(0, Number.isFinite(frame.rms) ? frame.rms : 0);
    if (render === 0 && mic < this.noiseFloor * 3)
      this.noiseFloor = this.noiseFloor * 0.96 + mic * 0.04;
    this.pairs.push({ render, mic, clipped: frame.clippedSamples > 0 });
    if (this.pairs.length > 100) this.pairs.shift();
    this.lastMetrics = this.computeMetrics();
    this.updateMode(this.lastMetrics);
    this.updateNearEnd(render, mic, this.lastMetrics);
    this.lastMetrics = { ...this.computeMetrics(), mode: this.mode, ducked: this.ducked };
    return this.metrics();
  }

  modeForPlayback(): DuplexMode {
    if (!this.options.naturalBargeInEnabled() && this.mode === "full")
      this.demote("command", "feature-disabled");
    return this.mode;
  }

  consumeAcceptedBarge(): boolean {
    if (!this.acceptedPending) return false;
    if (this.now() - this.acceptedAtMs > 2_500) {
      this.acceptedPending = false;
      return false;
    }
    this.acceptedPending = false;
    this.candidateNotified = false;
    return true;
  }

  metrics(): DuplexMetrics {
    return { ...this.lastMetrics, mode: this.mode, ducked: this.ducked };
  }

  reset(reason = "playback-ended"): void {
    this.nearEndFrames = 0;
    this.acceptedPending = false;
    this.setDucked(false);
    if (!this.options.naturalBargeInEnabled()) this.demote("command", reason);
  }

  private updateMode(metrics: DuplexMetrics): void {
    if (!this.echoCancellation) {
      this.demote("half", "echo-cancellation-unavailable");
      return;
    }
    if (!this.options.naturalBargeInEnabled()) {
      this.demote("command", "feature-disabled");
      return;
    }
    const minSamples = Math.max(10, this.options.minQualificationSamples ?? 25);
    const renderSamples = this.pairs.filter((pair) => pair.render > 0.005).length;
    const qualified = this.headset
      ? this.pairs.length >= Math.min(12, minSamples)
      : renderSamples >= minSamples &&
        metrics.correlation < 0.45 &&
        metrics.erleProxyDb >= 12 &&
        metrics.clippingRate < 0.02;
    if (
      qualified &&
      this.mode !== "full" &&
      this.now() >= this.promotionBlockedUntilMs
    ) {
      this.setMode("full", this.headset ? "headset-qualified" : "acoustic-qualified");
      return;
    }
    if (
      this.mode === "full" &&
      renderSamples >= Math.min(10, minSamples) &&
      (metrics.correlation > 0.78 || metrics.residualEchoProbability > 0.7 || metrics.clippingRate > 0.05)
    ) {
      this.promotionBlockedUntilMs = this.now() + 5_000;
      this.demote("command", "echo-leakage");
    }
  }

  private updateNearEnd(render: number, mic: number, metrics: DuplexMetrics): void {
    const independent =
      render > 0.002 &&
      mic >= Math.max(0.015, this.noiseFloor * 3.5) &&
      (this.headset || metrics.correlation < 0.68) &&
      metrics.clippingRate < 0.1;
    if (!independent) {
      this.nearEndFrames = 0;
      this.candidateNotified = false;
      if (this.ducked && !this.acceptedPending) this.setDucked(false);
      return;
    }
    this.nearEndFrames++;
    if (this.nearEndFrames >= Math.max(1, this.options.duckFrames ?? 2))
      this.setDucked(true);
    if (
      this.mode === "full" &&
      !this.acceptedPending &&
      !this.candidateNotified &&
      this.nearEndFrames >= Math.max(5, this.options.acceptFrames ?? 18)
    ) {
      if (this.options.semanticAuthorityEnabled?.()) {
        this.candidateNotified = true;
        // This marks acoustic qualification only. The V3 semantic actor still
        // decides backchannel vs interruption after transcription; playback
        // is merely ducked while that decision is pending.
        this.acceptedPending = true;
        this.acceptedAtMs = this.now();
        this.options.onCandidate?.({
          nearEndFrames: this.nearEndFrames,
          metrics: this.metrics(),
        });
        return;
      }
      this.acceptedPending = true;
      this.acceptedAtMs = this.now();
      this.options.onAccept?.();
    }
  }

  private computeMetrics(): DuplexMetrics {
    const active = this.pairs.filter((pair) => pair.render > 0.002);
    const correlation = pearson(active.map((pair) => pair.render), active.map((pair) => pair.mic));
    const renderMean = mean(active.map((pair) => pair.render));
    const micMean = mean(active.map((pair) => pair.mic));
    const erleProxyDb = active.length
      ? Math.max(-20, Math.min(60, 20 * Math.log10((renderMean + 1e-5) / (micMean + 1e-5))))
      : 0;
    const residualEchoProbability = active.length
      ? clamp01(Math.max(correlation, micMean / Math.max(0.001, renderMean * 0.8)))
      : 0;
    const clippingRate = this.pairs.length
      ? this.pairs.filter((pair) => pair.clipped).length / this.pairs.length
      : 0;
    return {
      mode: this.mode,
      samples: this.pairs.length,
      correlation,
      residualEchoProbability,
      erleProxyDb,
      clippingRate,
      headset: this.headset,
      echoCancellation: this.echoCancellation,
      ducked: this.ducked,
    };
  }

  private renderEnergyAt(now: number): number {
    let rms = 0;
    for (const reference of this.references) {
      if (now >= reference.startAtMs && now <= reference.startAtMs + reference.durationMs)
        rms = Math.max(rms, reference.rms);
    }
    return rms;
  }

  private pruneReferences(now: number): void {
    while (
      this.references.length &&
      this.references[0].startAtMs + this.references[0].durationMs < now - 500
    ) this.references.shift();
  }

  private setDucked(value: boolean): void {
    if (this.ducked === value) return;
    this.ducked = value;
    this.options.onDuck?.(value);
  }

  private demote(mode: Exclude<DuplexMode, "full">, reason: string): void {
    if (this.mode !== mode) this.setMode(mode, reason);
    if (mode === "half") this.setDucked(false);
  }

  private setMode(mode: DuplexMode, reason: string): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.options.onModeChange?.(mode, reason);
  }
}

function mean(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function pearson(left: number[], right: number[]): number {
  if (left.length < 4 || left.length !== right.length) return 0;
  const leftMean = mean(left);
  const rightMean = mean(right);
  let numerator = 0;
  let leftSquares = 0;
  let rightSquares = 0;
  for (let index = 0; index < left.length; index++) {
    const a = left[index] - leftMean;
    const b = right[index] - rightMean;
    numerator += a * b;
    leftSquares += a * a;
    rightSquares += b * b;
  }
  const denominator = Math.sqrt(leftSquares * rightSquares);
  return denominator > 1e-9 ? Math.max(-1, Math.min(1, numerator / denominator)) : 0;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
