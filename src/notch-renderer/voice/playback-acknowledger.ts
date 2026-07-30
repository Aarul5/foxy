import type {
  VoiceV3PlaybackAcknowledgement,
  VoiceV3PlaybackAckConfidence,
  VoiceV3ScheduledAudioIdentity,
} from "../../shared/voice-orchestration";

interface ScheduledChunk {
  identity: VoiceV3ScheduledAudioIdentity;
  startAtSeconds: number;
  durationSeconds: number;
}

export interface PlaybackAcknowledgerOptions {
  now?: () => number;
  emit: (acknowledgement: VoiceV3PlaybackAcknowledgement) => void;
}

/**
 * Maps WebAudio's monotonic render clock back onto an utterance source-sample
 * clock. It never sees text or PCM and cannot mutate conversation history.
 */
export class PlaybackAcknowledger {
  private chunks: ScheduledChunk[] = [];
  private acknowledgementSequence = -1;
  private highestContiguousSample = 0;
  private started = false;
  private stopped = false;
  private sessionKey = "";

  constructor(private readonly options: PlaybackAcknowledgerOptions) {}

  schedule(
    identity: VoiceV3ScheduledAudioIdentity,
    startAtSeconds: number,
    durationSeconds: number,
  ): void {
    validateIdentity(identity);
    if (
      !Number.isFinite(startAtSeconds) ||
      startAtSeconds < 0 ||
      !Number.isFinite(durationSeconds) ||
      durationSeconds <= 0
    ) {
      throw new Error("Invalid V3 playback schedule clock");
    }
    const expectedDuration =
      identity.sourceSampleCount / identity.sourceSampleRate;
    if (
      Math.abs(durationSeconds - expectedDuration) >
      Math.max(0.05, expectedDuration * 0.1)
    ) {
      throw new Error("V3 playback duration/sample identity mismatch");
    }
    const key = JSON.stringify([
      identity.sessionId,
      identity.turnId,
      identity.generationId,
      identity.utteranceId,
      identity.deviceEpoch,
    ]);
    if (!this.sessionKey) this.sessionKey = key;
    if (this.stopped || this.sessionKey !== key) {
      throw new Error("V3 playback schedule identity changed");
    }
    const previous = this.chunks.at(-1)?.identity;
    if (
      identity.chunkSequence !== this.chunks.length ||
      identity.sourceSampleStart !==
        (previous
          ? previous.sourceSampleStart + previous.sourceSampleCount
          : 0) ||
      (previous &&
        previous.sourceSampleRate !== identity.sourceSampleRate)
    ) {
      throw new Error("V3 playback schedule is not sample-contiguous");
    }
    this.chunks.push({
      identity: { ...identity },
      startAtSeconds,
      durationSeconds,
    });
  }

  tick(
    contextTimeSeconds: number,
    confidence: VoiceV3PlaybackAckConfidence = "scheduler_estimate",
  ): void {
    if (this.stopped || !this.chunks.length) return;
    const first = this.chunks[0];
    if (!this.started && contextTimeSeconds >= first.startAtSeconds) {
      this.started = true;
      this.highestContiguousSample = first.identity.sourceSampleStart;
      this.emit("started", first.identity, confidence);
    }
    if (!this.started) return;
    let highest = this.highestContiguousSample;
    for (const chunk of this.chunks) {
      if (contextTimeSeconds <= chunk.startAtSeconds) break;
      const elapsed = Math.min(
        chunk.durationSeconds,
        contextTimeSeconds - chunk.startAtSeconds,
      );
      const fraction = Math.max(0, elapsed / chunk.durationSeconds);
      const within = Math.min(
        chunk.identity.sourceSampleCount,
        Math.floor(chunk.identity.sourceSampleCount * fraction),
      );
      highest = Math.max(
        highest,
        chunk.identity.sourceSampleStart + within,
      );
      if (fraction < 1) break;
    }
    if (highest > this.highestContiguousSample) {
      this.highestContiguousSample = highest;
      this.emit(
        "progress",
        this.identityAt(highest),
        confidence,
      );
    }
  }

  completeChunk(
    chunkSequence: number,
    contextTimeSeconds: number,
  ): void {
    if (this.stopped) return;
    const chunk = this.chunks[chunkSequence];
    if (!chunk) throw new Error("Unknown V3 playback chunk completion");
    this.tick(
      Math.max(
        contextTimeSeconds,
        chunk.startAtSeconds + chunk.durationSeconds,
      ),
      "device_ack",
    );
    const end =
      chunk.identity.sourceSampleStart + chunk.identity.sourceSampleCount;
    if (end > this.highestContiguousSample) {
      this.highestContiguousSample = end;
      this.emit("progress", chunk.identity, "device_ack");
    }
  }

  stop(
    contextTimeSeconds: number,
    reason: string,
    confidence: VoiceV3PlaybackAckConfidence,
  ): VoiceV3PlaybackAcknowledgement | undefined {
    if (this.stopped || !this.chunks.length) return undefined;
    this.tick(contextTimeSeconds, confidence);
    this.stopped = true;
    if (!this.started) return undefined;
    return this.emit(
      "stopped",
      this.identityAt(this.highestContiguousSample),
      confidence,
      reason,
    );
  }

  snapshot(): {
    highestContiguousSample: number;
    acknowledgementSequence: number;
    started: boolean;
    stopped: boolean;
  } {
    return {
      highestContiguousSample: this.highestContiguousSample,
      acknowledgementSequence: this.acknowledgementSequence,
      started: this.started,
      stopped: this.stopped,
    };
  }

  private identityAt(sample: number): VoiceV3ScheduledAudioIdentity {
    return (
      this.chunks.find((chunk) => {
        const start = chunk.identity.sourceSampleStart;
        return sample >= start &&
          sample <= start + chunk.identity.sourceSampleCount;
      }) ?? this.chunks.at(-1)!
    ).identity;
  }

  private emit(
    type: VoiceV3PlaybackAcknowledgement["type"],
    identity: VoiceV3ScheduledAudioIdentity,
    confidence: VoiceV3PlaybackAckConfidence,
    reason?: string,
  ): VoiceV3PlaybackAcknowledgement {
    this.acknowledgementSequence++;
    const acknowledgement: VoiceV3PlaybackAcknowledgement = {
      schemaVersion: 3,
      acknowledgementId: [
        "playback",
        identity.sessionId.slice(0, 40),
        identity.utteranceId.slice(0, 40),
        this.acknowledgementSequence,
      ].join(":"),
      acknowledgementSequence: this.acknowledgementSequence,
      type,
      sessionId: identity.sessionId,
      turnId: identity.turnId,
      generationId: identity.generationId,
      utteranceId: identity.utteranceId,
      chunkSequence: identity.chunkSequence,
      deviceEpoch: identity.deviceEpoch,
      contentHash: identity.contentHash,
      highestContiguousSample: this.highestContiguousSample,
      confidence,
      occurredAtMs: (this.options.now ?? Date.now)(),
      ...(reason ? { reason } : {}),
    };
    this.options.emit({ ...acknowledgement });
    return acknowledgement;
  }
}

function validateIdentity(identity: VoiceV3ScheduledAudioIdentity): void {
  if (
    !identity ||
    !isId(identity.sessionId) ||
    !isId(identity.turnId) ||
    !isId(identity.utteranceId) ||
    !Number.isSafeInteger(identity.generationId) ||
    identity.generationId < 0 ||
    !Number.isSafeInteger(identity.chunkSequence) ||
    identity.chunkSequence < 0 ||
    !Number.isSafeInteger(identity.sourceSampleRate) ||
    identity.sourceSampleRate < 8_000 ||
    identity.sourceSampleRate > 96_000 ||
    !Number.isSafeInteger(identity.sourceSampleStart) ||
    identity.sourceSampleStart < 0 ||
    !Number.isSafeInteger(identity.sourceSampleCount) ||
    identity.sourceSampleCount <= 0 ||
    !/^[a-f0-9]{64}$/.test(identity.contentHash) ||
    !Number.isSafeInteger(identity.deviceEpoch) ||
    identity.deviceEpoch < 0
  ) {
    throw new Error("Invalid V3 scheduled audio identity");
  }
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  );
}
