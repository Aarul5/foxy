/**
 * Content-free, local speech-probability estimator for endpointing.
 *
 * This is deliberately lightweight so capture never waits on model download or
 * a second worker. It combines an adaptive room-noise floor with time-domain
 * speech features, smoothing, and a short hangover. RMS endpointing remains the
 * fail-safe if this classifier is disabled or throws.
 */
export class LocalVoiceActivityClassifier {
  private noiseRms = 0.004;
  private probability = 0;
  private hangoverFrames = 0;

  classify(samples: Float32Array): number {
    if (!(samples instanceof Float32Array) || samples.length === 0) return 0;
    let squareSum = 0;
    let peak = 0;
    let zeroCrossings = 0;
    let previous = samples[0] ?? 0;
    for (let index = 0; index < samples.length; index++) {
      const sample = Number.isFinite(samples[index]) ? samples[index] : 0;
      squareSum += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
      if (index > 0 && (sample >= 0) !== (previous >= 0)) zeroCrossings++;
      previous = sample;
    }
    const rms = Math.sqrt(squareSum / samples.length);
    const ratio = rms / Math.max(0.0005, this.noiseRms);
    const energy = clamp01((Math.log(Math.max(1, ratio)) - Math.log(1.25)) / Math.log(4.8));
    const zeroCrossingRate = zeroCrossings / Math.max(1, samples.length - 1);
    const speechBand = clamp01(1 - Math.abs(zeroCrossingRate - 0.12) / 0.16);
    const crest = rms > 0 ? peak / rms : 0;
    const dynamics = clamp01((crest - 1.4) / 3.6);
    let raw = 0.8 * energy + 0.12 * speechBand + 0.08 * dynamics;
    if (ratio < 1.35) raw *= 0.2;

    // Fast attack, slow release. The hangover bridges unvoiced consonants and
    // prevents a single low-energy frame from looking like end-of-turn silence.
    const smoothing = raw > this.probability ? 0.65 : 0.2;
    this.probability += (raw - this.probability) * smoothing;
    if (this.probability >= 0.65) this.hangoverFrames = 8;
    else if (this.hangoverFrames > 0) {
      this.hangoverFrames--;
      this.probability = Math.max(this.probability, 0.55);
    }

    // Learn the room only from frames which are very unlikely to be speech.
    if (raw < 0.25) {
      const boundedRms = Math.min(0.04, Math.max(0.0005, rms));
      this.noiseRms = this.noiseRms * 0.98 + boundedRms * 0.02;
    }
    return clamp01(this.probability);
  }

  reset(): void {
    this.noiseRms = 0.004;
    this.probability = 0;
    this.hangoverFrames = 0;
  }

  snapshot(): { noiseRms: number; probability: number; hangoverFrames: number } {
    return {
      noiseRms: this.noiseRms,
      probability: this.probability,
      hangoverFrames: this.hangoverFrames,
    };
  }
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}
