import {
  isLossyVoiceEvent,
  validateVoiceEvent,
  type VoiceEvent,
  type VoiceEventKind,
} from "./events";

export interface VoiceEventSubscriptionOptions {
  id: string;
  maxQueue?: number;
  kinds?: VoiceEventKind[];
}

export interface VoiceEventSubscriberStats {
  id: string;
  queued: number;
  processing: boolean;
  delivered: number;
  droppedDiagnostics: number;
  errors: number;
}

export interface VoiceEventBusOptions {
  onSubscriberError?: (subscriberId: string, event: VoiceEvent) => void;
}

export type VoiceEventHandler = (event: VoiceEvent) => void | Promise<void>;

class SubscriberMailbox {
  private queue: VoiceEvent[] = [];
  private processing = false;
  private delivered = 0;
  private droppedDiagnostics = 0;
  private errors = 0;
  private readonly capacityWaiters: Array<() => void> = [];
  private readonly idleWaiters: Array<() => void> = [];
  private readonly maxQueue: number;
  private readonly kinds?: Set<VoiceEventKind>;

  constructor(
    readonly id: string,
    private readonly handler: VoiceEventHandler,
    options: VoiceEventSubscriptionOptions,
    private readonly onError?: (subscriberId: string, event: VoiceEvent) => void,
  ) {
    this.maxQueue = Math.max(1, Math.min(1_024, options.maxQueue ?? 64));
    this.kinds = options.kinds ? new Set(options.kinds) : undefined;
  }

  accepts(event: VoiceEvent): boolean {
    return !this.kinds || this.kinds.has(event.kind);
  }

  async enqueue(event: VoiceEvent): Promise<boolean> {
    if (!this.accepts(event)) return false;
    if (isLossyVoiceEvent(event) && this.queue.length >= this.maxQueue) {
      this.droppedDiagnostics += 1;
      return false;
    }
    while (this.queue.length >= this.maxQueue) {
      await new Promise<void>((resolve) => this.capacityWaiters.push(resolve));
    }
    this.queue.push(event);
    void this.pump();
    return true;
  }

  async whenIdle(): Promise<void> {
    if (!this.processing && this.queue.length === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  stats(): VoiceEventSubscriberStats {
    return {
      id: this.id,
      queued: this.queue.length,
      processing: this.processing,
      delivered: this.delivered,
      droppedDiagnostics: this.droppedDiagnostics,
      errors: this.errors,
    };
  }

  private async pump(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    while (this.queue.length > 0) {
      const event = this.queue.shift()!;
      this.capacityWaiters.shift()?.();
      try {
        await this.handler(event);
      } catch {
        this.errors += 1;
        this.onError?.(this.id, event);
      } finally {
        this.delivered += 1;
      }
    }
    this.processing = false;
    while (this.idleWaiters.length > 0) this.idleWaiters.shift()?.();
  }
}

export class VoiceEventBus {
  private readonly subscribers = new Map<string, SubscriberMailbox>();
  private readonly sessionChains = new Map<string, Promise<void>>();
  private readonly lastSequenceBySession = new Map<string, number>();

  constructor(private readonly options: VoiceEventBusOptions = {}) {}

  subscribe(
    handler: VoiceEventHandler,
    options: VoiceEventSubscriptionOptions,
  ): () => void {
    if (!options.id || this.subscribers.has(options.id)) {
      throw new Error("Voice event subscriber id must be unique");
    }
    const mailbox = new SubscriberMailbox(
      options.id,
      handler,
      options,
      this.options.onSubscriberError,
    );
    this.subscribers.set(options.id, mailbox);
    return () => this.subscribers.delete(options.id);
  }

  async publish(event: VoiceEvent): Promise<void> {
    validateVoiceEvent(event);
    const previous = this.sessionChains.get(event.sessionId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      const lastSequence = this.lastSequenceBySession.get(event.sessionId);
      if (lastSequence !== undefined && event.seq <= lastSequence) {
        throw new Error("Voice event sequence must increase per session");
      }
      this.lastSequenceBySession.set(event.sessionId, event.seq);
      await Promise.all(
        [...this.subscribers.values()].map((subscriber) => subscriber.enqueue(event)),
      );
    });
    this.sessionChains.set(event.sessionId, current);
    try {
      await current;
    } finally {
      if (this.sessionChains.get(event.sessionId) === current) {
        this.sessionChains.delete(event.sessionId);
      }
    }
  }

  async whenIdle(): Promise<void> {
    await Promise.all([...this.sessionChains.values()]);
    await Promise.all([...this.subscribers.values()].map((subscriber) => subscriber.whenIdle()));
  }

  getStats(): VoiceEventSubscriberStats[] {
    return [...this.subscribers.values()].map((subscriber) => subscriber.stats());
  }
}
