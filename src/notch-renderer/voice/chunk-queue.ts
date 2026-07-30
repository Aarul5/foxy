// Ordering/completion logic for streamed speech chunks — pure so it's testable
// without DOM Audio. The Tts class drives actual playback from it.
// SpeechChunk deliberately omits outOfBand: that's caller-side delivery
// metadata the controller checks BEFORE queuing (controller.onPlayChunk).
import type { VoiceV3ScheduledAudioIdentity } from "../../shared/voice-orchestration";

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
  encoding?: "pcm_s16le" | "pcm_f32le" | "wav" | "opus";
  sampleRate?: number;
  channels?: number;
  durationMs?: number;
  timestampMs?: number;
  segmentId?: string;
  segmentSequence?: number;
  segmentFinal?: boolean;
  v3Identity?: VoiceV3ScheduledAudioIdentity;
}

export type PushResult = "reset" | "queued" | "stale" | "duplicate";

export class ChunkQueue {
  private turn = -1;
  private generation = 0;
  private q: SpeechChunk[] = [];
  private finalSeen = false;
  private lastSequence = -1;
  private seenSegments = new Set<string>();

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
      this.lastSequence = -1;
      this.seenSegments.clear();
      result = "reset";
    }
    const identity = `${c.segmentId ?? "turn"}:${c.segmentSequence ?? c.seq}`;
    if (this.seenSegments.has(identity)) return "duplicate";
    if (c.seq <= this.lastSequence) return "stale";
    this.seenSegments.add(identity);
    this.lastSequence = c.seq;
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
