/** Raised when asynchronous work settles after its voice generation ended. */
export class VoiceGenerationSupersededError extends Error {
  readonly code = "VOICE_GENERATION_SUPERSEDED";

  constructor(
    readonly capturedGeneration: number,
    readonly currentGeneration: number,
    readonly source: string,
  ) {
    super(
      `Voice ${source} belongs to generation ${capturedGeneration}; current generation is ${currentGeneration}`,
    );
    this.name = "VoiceGenerationSupersededError";
  }
}

export function isVoiceGenerationSupersededError(
  error: unknown,
): error is VoiceGenerationSupersededError {
  return (
    error instanceof VoiceGenerationSupersededError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "VOICE_GENERATION_SUPERSEDED")
  );
}

export interface GenerationQuarantineOptions {
  currentGeneration: () => number;
  onQuarantine?: (event: {
    capturedGeneration: number;
    currentGeneration: number;
    source: string;
  }) => void;
}

/**
 * Guards results from work that cannot be reliably cancelled (for example, a
 * connector that completes after its parent LLM process was aborted).
 */
export class GenerationQuarantine {
  private quarantined = 0;

  constructor(private readonly options: GenerationQuarantineOptions) {}

  capture(): number {
    return this.options.currentGeneration();
  }

  assertCurrent(capturedGeneration: number, source: string): void {
    const currentGeneration = this.options.currentGeneration();
    if (capturedGeneration === currentGeneration) return;
    this.quarantined += 1;
    this.options.onQuarantine?.({
      capturedGeneration,
      currentGeneration,
      source,
    });
    throw new VoiceGenerationSupersededError(
      capturedGeneration,
      currentGeneration,
      source,
    );
  }

  deliver<T>(
    capturedGeneration: number,
    source: string,
    deliver: () => T,
  ): T {
    this.assertCurrent(capturedGeneration, source);
    return deliver();
  }

  quarantinedCount(): number {
    return this.quarantined;
  }
}
