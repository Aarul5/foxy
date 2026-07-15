import type { VoiceTurnContext } from "../../../../shared/voice-orchestration";

export type VoiceCancellationScope =
  | "stt"
  | "model"
  | "tool"
  | "tts"
  | "playback";

export interface VoiceCancellationSnapshot {
  sessionId: string;
  turnId: number;
  generation: number;
  activeChildren: number;
  quarantinedOutcomes: number;
}

export interface VoiceChildCancellation {
  key: string;
  scope: VoiceCancellationScope;
  signal: AbortSignal;
  abort(reason?: unknown): void;
}

export class TurnCancellationTree {
  private turnId = 0;
  private generation = 0;
  private root = new AbortController();
  private readonly children = new Map<string, AbortController>();
  private quarantinedOutcomes = 0;
  private disposed = false;

  constructor(readonly sessionId: string) {}

  setTurn(turnId: number): void {
    this.requireActive();
    if (!Number.isSafeInteger(turnId) || turnId <= this.turnId) {
      throw new Error("Voice turn id must increase");
    }
    this.turnId = turnId;
  }

  createChild(scope: VoiceCancellationScope, id = "default"): VoiceChildCancellation {
    this.requireActive();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) {
      throw new Error("Invalid voice cancellation child id");
    }
    const key = `${scope}:${id}`;
    this.children.get(key)?.abort("replaced child scope");
    const child = new AbortController();
    const abortFromRoot = () => child.abort(this.root.signal.reason);
    if (this.root.signal.aborted) abortFromRoot();
    else this.root.signal.addEventListener("abort", abortFromRoot, { once: true });
    child.signal.addEventListener(
      "abort",
      () => {
        this.root.signal.removeEventListener("abort", abortFromRoot);
        if (this.children.get(key) === child) this.children.delete(key);
      },
      { once: true },
    );
    this.children.set(key, child);
    return {
      key,
      scope,
      signal: child.signal,
      abort: (reason?: unknown) => child.abort(reason),
    };
  }

  /** Generation is advanced before any synchronous abort callback can run. */
  advance(reason: unknown = "voice turn replaced"): number {
    this.requireActive();
    const previousRoot = this.root;
    this.generation += 1;
    this.root = new AbortController();
    previousRoot.abort(reason);
    this.children.clear();
    return this.generation;
  }

  abortChild(scope: VoiceCancellationScope, id = "default", reason?: unknown): boolean {
    const child = this.children.get(`${scope}:${id}`);
    if (!child) return false;
    child.abort(reason);
    return true;
  }

  isCurrent(context: Pick<VoiceTurnContext, "sessionId" | "turnId" | "generation">): boolean {
    return (
      context.sessionId === this.sessionId &&
      context.turnId === this.turnId &&
      context.generation === this.generation
    );
  }

  acceptOutcome(
    context: Pick<VoiceTurnContext, "sessionId" | "turnId" | "generation">,
    cancellable: boolean,
  ): boolean {
    if (this.isCurrent(context)) return true;
    if (!cancellable) this.quarantinedOutcomes += 1;
    return false;
  }

  snapshot(): VoiceCancellationSnapshot {
    return {
      sessionId: this.sessionId,
      turnId: this.turnId,
      generation: this.generation,
      activeChildren: this.children.size,
      quarantinedOutcomes: this.quarantinedOutcomes,
    };
  }

  dispose(reason: unknown = "voice session disposed"): void {
    if (this.disposed) return;
    this.advance(reason);
    this.disposed = true;
    this.root.abort(reason);
    this.children.clear();
  }

  private requireActive(): void {
    if (this.disposed) throw new Error("Voice cancellation tree is disposed");
  }
}
