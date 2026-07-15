import { randomUUID } from "crypto";
import type { VoiceTurnContext } from "../../../shared/voice-orchestration";

export interface VoiceTurnTrackerOptions {
  now?: () => number;
  newTraceId?: () => string;
}

/**
 * Temporary turn identity authority used until Phase 1 introduces the event
 * bus. A generation bump invalidates every context issued before a cancel.
 */
export class VoiceTurnTracker {
  private turnSequence = 0;
  private generation = 0;
  private readonly now: () => number;
  private readonly newTraceId: () => string;

  constructor(options: VoiceTurnTrackerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.newTraceId = options.newTraceId ?? randomUUID;
  }

  start(sessionId: string, traceId?: string): VoiceTurnContext {
    return {
      traceId: traceId ?? this.newTraceId(),
      sessionId,
      turnId: ++this.turnSequence,
      generation: this.generation,
      turnStartedAtMs: this.now(),
    };
  }

  interrupt(): number {
    return ++this.generation;
  }

  isCurrent(context: VoiceTurnContext): boolean {
    return context.generation === this.generation;
  }

  currentGeneration(): number {
    return this.generation;
  }
}
