// Ordering/completion logic for streamed speech chunks — pure so it's testable
// without DOM Audio. The Tts class drives actual playback from it.
// SpeechChunk deliberately omits outOfBand: that's caller-side delivery
// metadata the controller checks BEFORE queuing (controller.onPlayChunk).

export interface SpeechChunk {
  turnId: number;
  generation?: number;
  traceId?: string;
  sessionId?: string;
  turnStartedAtMs?: number;
  chunkCreatedAtMs?: number;
  seq: number;
  final: boolean;
  bytes: Uint8Array;
  mime: string;
}

export type PushResult = "reset" | "queued" | "stale";

export class ChunkQueue {
  private turn = -1;
  private generation = 0;
  private q: SpeechChunk[] = [];
  private finalSeen = false;

  /** Enqueue a chunk. A newer turnId resets the queue; an older one is dropped. */
  push(c: SpeechChunk): PushResult {
    if (c.turnId < this.turn) return "stale";
    const incomingGeneration = c.generation ?? 0;
    if (c.turnId === this.turn && incomingGeneration < this.generation)
      return "stale";
    let result: PushResult = "queued";
    if (
      c.turnId > this.turn ||
      (c.turnId === this.turn && incomingGeneration > this.generation)
    ) {
      this.turn = c.turnId;
      this.generation = incomingGeneration;
      this.q = [];
      this.finalSeen = false;
      result = "reset";
    }
    if (c.final) this.finalSeen = true;
    if (c.bytes && c.bytes.length > 0) this.q.push(c);
    return result;
  }

  next(): SpeechChunk | null {
    return this.q.shift() ?? null;
  }

  /** True once the final marker arrived AND all audio has been drained. */
  isDone(): boolean {
    return this.finalSeen && this.q.length === 0;
  }

  clear(): void {
    this.q = [];
    this.finalSeen = false;
    // Preserve the turn as a cancellation barrier. Late chunks from the same
    // generation stay stale; a newer turnId or generation can still proceed.
    if (this.turn >= 0) this.generation++;
  }
}
