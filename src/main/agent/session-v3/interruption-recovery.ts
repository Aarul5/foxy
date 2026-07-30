import type {
  PlaybackAckConfidence,
  SessionCommand,
} from "./commands";
import type { SessionProjection } from "./state";

export const FINAL_PLAYBACK_ACK_TIMEOUT_MS = 180;

type PlaybackStoppedPayload = Extract<
  SessionCommand,
  { kind: "playback.stopped" }
>["payload"];

interface PendingFinalPlaybackAck {
  utteranceId: string;
  generationId: number;
  deviceEpoch: number;
  highestContiguousSample: number;
  ackSequence: number;
  chunkSequence: number;
  contentHash: string;
  deadlineAtMs: number;
  reason: string;
}

/**
 * Bounded barrier between interruption cancellation and heard-history repair.
 * A real device acknowledgement wins. On timeout, the barrier produces a
 * conservative unknown-confidence stop at the last device-confirmed sample.
 */
export class FinalPlaybackAckBarrier {
  private pending: PendingFinalPlaybackAck | null = null;

  arm(
    state: SessionProjection,
    nowMs: number,
    reason: string,
  ): boolean {
    const playback = state.playback;
    if (
      playback.status !== "playing" ||
      !playback.utteranceId ||
      playback.generationId === null ||
      playback.deviceEpoch === null ||
      playback.chunkSequence === null ||
      !playback.contentHash
    ) {
      return false;
    }
    this.pending = {
      utteranceId: playback.utteranceId,
      generationId: playback.generationId,
      deviceEpoch: playback.deviceEpoch,
      highestContiguousSample:
        playback.highestDeviceAcknowledgedSample,
      ackSequence: playback.lastAckSequence + 1,
      chunkSequence: playback.chunkSequence,
      contentHash: playback.contentHash,
      deadlineAtMs: nowMs + FINAL_PLAYBACK_ACK_TIMEOUT_MS,
      reason,
    };
    return true;
  }

  acknowledge(input: {
    utteranceId: string;
    generationId: number;
  }): boolean {
    if (
      !this.pending ||
      this.pending.utteranceId !== input.utteranceId ||
      this.pending.generationId !== input.generationId
    ) {
      return false;
    }
    this.pending = null;
    return true;
  }

  expire(nowMs: number): PlaybackStoppedPayload | undefined {
    if (!this.pending || nowMs < this.pending.deadlineAtMs) {
      return undefined;
    }
    const pending = this.pending;
    this.pending = null;
    const confidence: PlaybackAckConfidence = "unknown";
    return {
      utteranceId: pending.utteranceId,
      generationId: pending.generationId,
      deviceEpoch: pending.deviceEpoch,
      highestContiguousSample: pending.highestContiguousSample,
      ackSequence: pending.ackSequence,
      chunkSequence: pending.chunkSequence,
      contentHash: pending.contentHash,
      confidence,
      reason: `${pending.reason}_ack_timeout`,
    };
  }

  deadlineAtMs(): number | undefined {
    return this.pending?.deadlineAtMs;
  }

  clear(): void {
    this.pending = null;
  }
}
