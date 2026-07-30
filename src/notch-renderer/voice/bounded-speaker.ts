import { ChunkQueue, type PushResult, type SpeechChunk } from "./chunk-queue";
import type { VoiceV3PlaybackAcknowledgement } from "../../shared/voice-orchestration";
import { PlaybackAcknowledger } from "./playback-acknowledger";

interface AudioParamLike {
  setValueAtTime(value: number, time: number): void;
  linearRampToValueAtTime(value: number, time: number): void;
}

interface GainLike {
  gain: AudioParamLike;
  connect(destination: unknown): void;
}

interface SourceLike {
  buffer: AudioBuffer | null;
  onended: (() => void) | null;
  connect(destination: unknown): void;
  start(time?: number): void;
  stop(): void;
}

interface AudioContextLike {
  currentTime: number;
  destination: unknown;
  state: string;
  resume(): Promise<void>;
  decodeAudioData(data: ArrayBuffer): Promise<AudioBuffer>;
  createBuffer(
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ): AudioBuffer;
  createBufferSource(): SourceLike;
  createGain(): GainLike;
}

export interface SpeakerMetrics {
  queuedBytes: number;
  activeSources: number;
  bufferedMs: number;
  underruns: number;
  droppedForCapacity: number;
  flushCount: number;
}

export interface SpeakerCallbacks {
  onFirstAudible?: () => void;
  onComplete?: () => void;
  onDecodeError?: (category: "unsupported-encoding" | "decode") => void;
  onRenderReference?: (value: {
    turnId: number;
    generation: number;
    startAtMs: number;
    durationMs: number;
    rms: number;
  }) => void;
  onPlaybackAcknowledgement?: (
    value: VoiceV3PlaybackAcknowledgement,
  ) => void;
}

export interface BoundedSpeakerOptions {
  contextFactory?: () => AudioContextLike;
  maxQueuedBytes?: number;
  lowWaterMs?: number;
  highWaterMs?: number;
  crossfadeMs?: number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  setProgressInterval?: typeof setInterval;
  clearProgressInterval?: typeof clearInterval;
  now?: () => number;
}

/** Scheduled, bounded Web Audio speaker with deterministic generation flush. */
export class BoundedWebAudioSpeaker {
  private readonly queue = new ChunkQueue();
  private readonly maxQueuedBytes: number;
  private readonly lowWaterMs: number;
  private readonly highWaterMs: number;
  private readonly crossfadeMs: number;
  private context: AudioContextLike | null = null;
  private queuedBytes = 0;
  private scheduledUntil = 0;
  private decoding = false;
  private epoch = 0;
  private active = new Set<SourceLike>();
  private activeGains = new Map<SourceLike, GainLike>();
  private ducked = false;
  private callbacks: SpeakerCallbacks = {};
  private audibleTimer: ReturnType<typeof setTimeout> | null = null;
  private firstAudible = false;
  private completionReported = false;
  private acknowledger: PlaybackAcknowledger | null = null;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private underruns = 0;
  private droppedForCapacity = 0;
  private flushCount = 0;

  constructor(private readonly options: BoundedSpeakerOptions = {}) {
    this.maxQueuedBytes = Math.max(65_536, options.maxQueuedBytes ?? 8_388_608);
    this.lowWaterMs = Math.max(0, options.lowWaterMs ?? 45);
    this.highWaterMs = Math.max(this.lowWaterMs, options.highWaterMs ?? 1_500);
    this.crossfadeMs = Math.max(0, options.crossfadeMs ?? 12);
  }

  enqueue(chunk: SpeechChunk, callbacks: SpeakerCallbacks = {}): PushResult | "capacity" {
    if (
      chunk.bytes.byteLength > 0 &&
      this.queuedBytes + chunk.bytes.byteLength > this.maxQueuedBytes
    ) {
      this.droppedForCapacity++;
      return "capacity";
    }
    const result = this.queue.push(chunk);
    if (result === "stale" || result === "duplicate") return result;
    if (result === "reset") {
      this.stopAcknowledgement("generation_replaced", "scheduler_estimate");
      this.epoch++;
      this.decoding = false;
      this.stopScheduled(true);
      this.queuedBytes = 0;
      this.scheduledUntil = 0;
      this.firstAudible = false;
      this.completionReported = false;
    }
    this.callbacks = callbacks;
    this.queuedBytes += chunk.bytes.byteLength;
    void this.pump();
    return result;
  }

  flush(reason = "flush"): SpeakerMetrics {
    this.flushCount++;
    this.stopAcknowledgement(reason, "scheduler_estimate");
    this.epoch++;
    this.queue.clear();
    this.queuedBytes = 0;
    this.stopScheduled(true);
    this.scheduledUntil = 0;
    this.decoding = false;
    this.firstAudible = false;
    this.completionReported = false;
    return this.metrics();
  }

  metrics(): SpeakerMetrics {
    const context = this.context;
    return {
      queuedBytes: this.queuedBytes,
      activeSources: this.active.size,
      bufferedMs: context
        ? Math.max(0, Math.round((this.scheduledUntil - context.currentTime) * 1_000))
        : 0,
      underruns: this.underruns,
      droppedForCapacity: this.droppedForCapacity,
      flushCount: this.flushCount,
    };
  }

  /** Duck scheduled/playing audio immediately while keeping queue timing. */
  setDucked(value: boolean): void {
    if (this.ducked === value) return;
    this.ducked = value;
    const context = this.context;
    if (!context) return;
    const target = value ? 0.18 : 1;
    for (const gain of this.activeGains.values()) {
      gain.gain.setValueAtTime(target, context.currentTime);
      gain.gain.linearRampToValueAtTime(target, context.currentTime + 0.02);
    }
  }

  private async pump(): Promise<void> {
    if (this.decoding) return;
    this.decoding = true;
    const epoch = this.epoch;
    try {
      while (epoch === this.epoch) {
        const chunk = this.queue.next();
        if (!chunk) break;
        this.queuedBytes = Math.max(0, this.queuedBytes - chunk.bytes.byteLength);
        if (
          chunk.encoding !== undefined &&
          chunk.encoding !== "wav" &&
          chunk.encoding !== "pcm_s16le" &&
          chunk.encoding !== "pcm_f32le"
        ) {
          this.callbacks.onDecodeError?.("unsupported-encoding");
          continue;
        }
        try {
          const context = this.getContext();
          if (context.state === "suspended") await context.resume();
          const decoded = (chunk.encoding ?? "wav") === "wav"
            ? await decodeCompressed(context, chunk.bytes)
            : decodePcm(context, chunk);
          if (epoch !== this.epoch) return;
          this.schedule(context, chunk, decoded, epoch);
          if (
            (this.scheduledUntil - context.currentTime) * 1_000 >
            this.highWaterMs
          ) {
            break;
          }
        } catch {
          if (epoch === this.epoch) this.callbacks.onDecodeError?.("decode");
        }
      }
    } finally {
      if (epoch === this.epoch) {
        this.decoding = false;
        this.maybeComplete();
      }
    }
  }

  private schedule(
    context: AudioContextLike,
    chunk: SpeechChunk,
    decoded: AudioBuffer,
    epoch: number,
  ): void {
    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = decoded;
    source.connect(gain);
    gain.connect(context.destination);
    const lead = this.firstAudible ? 0.005 : this.lowWaterMs / 1_000;
    const nowStart = context.currentTime + lead;
    if (this.firstAudible && this.scheduledUntil <= context.currentTime + 0.005)
      this.underruns++;
    const startAt = Math.max(
      nowStart,
      this.scheduledUntil - this.crossfadeMs / 1_000,
    );
    const endAt = startAt + decoded.duration;
    const fade = Math.min(this.crossfadeMs / 1_000, decoded.duration / 3);
    const targetGain = this.ducked ? 0.18 : 1;
    gain.gain.setValueAtTime(fade ? 0 : targetGain, startAt);
    if (fade) gain.gain.linearRampToValueAtTime(targetGain, startAt + fade);
    if (fade) {
      gain.gain.setValueAtTime(targetGain, Math.max(startAt + fade, endAt - fade));
      gain.gain.linearRampToValueAtTime(0, endAt);
    }
    source.onended = () => {
      if (chunk.v3Identity) {
        this.acknowledger?.completeChunk(
          chunk.v3Identity.chunkSequence,
          context.currentTime,
        );
      }
      this.active.delete(source);
      this.activeGains.delete(source);
      if (epoch !== this.epoch) return;
      void this.pump();
      this.maybeComplete();
    };
    this.scheduledUntil = Math.max(this.scheduledUntil, endAt);
    if (chunk.v3Identity) {
      this.scheduleAcknowledgement(
        chunk.v3Identity,
        startAt,
        decoded.duration,
        context,
      );
    }
    this.active.add(source);
    this.activeGains.set(source, gain);
    this.callbacks.onRenderReference?.({
      turnId: chunk.turnId,
      generation: chunk.generation ?? 0,
      startAtMs:
        (this.options.now ?? Date.now)() +
        Math.max(0, (startAt - context.currentTime) * 1_000),
      durationMs: decoded.duration * 1_000,
      rms: audioRms(decoded),
    });
    if (!this.firstAudible) {
      this.firstAudible = true;
      const delay = Math.max(0, (startAt - context.currentTime) * 1_000);
      this.audibleTimer = (this.options.setTimer ?? setTimeout)(() => {
        this.audibleTimer = null;
        if (epoch === this.epoch) this.callbacks.onFirstAudible?.();
      }, delay);
    }
    source.start(startAt);
  }

  private maybeComplete(): void {
    if (
      !this.completionReported &&
      !this.decoding &&
      this.active.size === 0 &&
      this.queue.isDone()
    ) {
      this.completionReported = true;
      this.stopAcknowledgement("complete", "device_ack");
      this.callbacks.onComplete?.();
    }
  }

  private stopScheduled(clearTimer: boolean): void {
    if (clearTimer && this.audibleTimer) {
      (this.options.clearTimer ?? clearTimeout)(this.audibleTimer);
      this.audibleTimer = null;
    }
    for (const source of this.active) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Already ended.
      }
    }
    this.active.clear();
    this.activeGains.clear();
  }

  private scheduleAcknowledgement(
    identity: NonNullable<SpeechChunk["v3Identity"]>,
    startAtSeconds: number,
    durationSeconds: number,
    context: AudioContextLike,
  ): void {
    if (!this.acknowledger) {
      this.acknowledger = new PlaybackAcknowledger({
        now: this.options.now,
        emit: (acknowledgement) =>
          this.callbacks.onPlaybackAcknowledgement?.(acknowledgement),
      });
    }
    this.acknowledger.schedule(
      identity,
      startAtSeconds,
      durationSeconds,
    );
    if (!this.progressTimer) {
      this.progressTimer = (
        this.options.setProgressInterval ?? setInterval
      )(() => {
        this.acknowledger?.tick(
          context.currentTime,
          "scheduler_estimate",
        );
      }, 75);
    }
  }

  private stopAcknowledgement(
    reason: string,
    confidence: "device_ack" | "scheduler_estimate" | "unknown",
  ): void {
    if (this.progressTimer) {
      (this.options.clearProgressInterval ?? clearInterval)(
        this.progressTimer,
      );
      this.progressTimer = null;
    }
    const context = this.context;
    this.acknowledger?.stop(
      context?.currentTime ?? 0,
      reason,
      confidence,
    );
    this.acknowledger = null;
  }

  private getContext(): AudioContextLike {
    if (!this.context) {
      this.context = this.options.contextFactory
        ? this.options.contextFactory()
        : (new AudioContext({ latencyHint: "interactive" }) as AudioContextLike);
    }
    return this.context;
  }
}

async function decodeCompressed(
  context: AudioContextLike,
  bytes: Uint8Array,
): Promise<AudioBuffer> {
  const input = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return context.decodeAudioData(input);
}

function decodePcm(context: AudioContextLike, chunk: SpeechChunk): AudioBuffer {
  const channels = chunk.channels ?? 0;
  const sampleRate = chunk.sampleRate ?? 0;
  const bytesPerSample = chunk.encoding === "pcm_s16le" ? 2 : 4;
  if (
    !Number.isSafeInteger(channels) ||
    channels < 1 ||
    channels > 2 ||
    !Number.isSafeInteger(sampleRate) ||
    sampleRate < 8_000 ||
    sampleRate > 96_000 ||
    !chunk.bytes.byteLength ||
    chunk.bytes.byteLength % (channels * bytesPerSample) !== 0
  ) {
    throw new Error("invalid PCM frame");
  }
  const frameCount = chunk.bytes.byteLength / (channels * bytesPerSample);
  const output = context.createBuffer(channels, frameCount, sampleRate);
  const view = new DataView(
    chunk.bytes.buffer,
    chunk.bytes.byteOffset,
    chunk.bytes.byteLength,
  );
  for (let channel = 0; channel < channels; channel++) {
    const target = output.getChannelData(channel);
    for (let frame = 0; frame < frameCount; frame++) {
      const offset = (frame * channels + channel) * bytesPerSample;
      target[frame] = chunk.encoding === "pcm_s16le"
        ? view.getInt16(offset, true) / 32_768
        : view.getFloat32(offset, true);
    }
  }
  return output;
}

function audioRms(buffer: AudioBuffer): number {
  if (!buffer.numberOfChannels || !buffer.length) return 0;
  const samples = buffer.getChannelData(0);
  const stride = Math.max(1, Math.floor(samples.length / 2_048));
  let squares = 0;
  let count = 0;
  for (let index = 0; index < samples.length; index += stride) {
    squares += samples[index] * samples[index];
    count++;
  }
  return count ? Math.sqrt(squares / count) : 0;
}
