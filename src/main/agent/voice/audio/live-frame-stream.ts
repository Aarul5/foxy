import type { VoiceAudioInputFrame } from "../providers/types";

export interface LiveFrameStreamOptions {
  maxFrames?: number;
  maxBytes?: number;
}

/** Bounded producer/consumer bridge from renderer IPC to streaming STT. */
export class LiveVoiceFrameStream implements AsyncIterable<VoiceAudioInputFrame> {
  private readonly values: VoiceAudioInputFrame[] = [];
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<VoiceAudioInputFrame>) => void;
    reject: (error: Error) => void;
  }> = [];
  private readonly maxFrames: number;
  private readonly maxBytes: number;
  private queuedBytes = 0;
  private closed = false;
  private failure: Error | null = null;
  private droppedFrames = 0;

  constructor(options: LiveFrameStreamOptions = {}) {
    this.maxFrames = Math.max(1, options.maxFrames ?? 100);
    this.maxBytes = Math.max(1280, options.maxBytes ?? 131_072);
  }

  push(frame: VoiceAudioInputFrame): boolean {
    if (this.closed || this.failure) return false;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: frame, done: false });
      return true;
    }
    if (
      this.values.length >= this.maxFrames ||
      this.queuedBytes + frame.data.byteLength > this.maxBytes
    ) {
      this.droppedFrames++;
      return false;
    }
    this.values.push(frame);
    this.queuedBytes += frame.data.byteLength;
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter.resolve({ value: undefined, done: true });
  }

  fail(error: Error): void {
    if (this.closed || this.failure) return;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  stats(): { queuedFrames: number; queuedBytes: number; droppedFrames: number } {
    return {
      queuedFrames: this.values.length,
      queuedBytes: this.queuedBytes,
      droppedFrames: this.droppedFrames,
    };
  }

  [Symbol.asyncIterator](): AsyncIterator<VoiceAudioInputFrame> {
    return {
      next: () => {
        if (this.values.length) {
          const value = this.values.shift()!;
          this.queuedBytes -= value.data.byteLength;
          return Promise.resolve({ value, done: false });
        }
        if (this.failure) return Promise.reject(this.failure);
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) =>
          this.waiters.push({ resolve, reject }),
        );
      },
      return: async () => {
        this.close();
        this.values.length = 0;
        this.queuedBytes = 0;
        return { value: undefined, done: true };
      },
    };
  }
}
