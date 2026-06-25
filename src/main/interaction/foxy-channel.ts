// Foxy — InteractionChannel that renders broker requests as the Foxy speech
// bubble (the same surface + mascot alert animation used by permissions), so
// agent ask/confirm/present alerts look and behave like permission alerts.
//
// This channel is thin: it tracks active requests and emits IPC to the
// renderer. The window resize + mascot isAlert animation are driven by the
// injected `refreshAlert` callback (main recomputes from permissions + active
// interactions together), so the two alert sources stay coordinated.

import { InteractionChannel, InteractionRequest } from "./broker";

export interface FoxyChannelDeps {
  /** Push an IPC message to the Foxy mascot renderer. */
  send: (channel: string, payload: unknown) => void;
  /** Recompute window-visible + mascot isAlert from all alert sources. */
  refreshAlert: () => void;
}

export class FoxyInteractionChannel implements InteractionChannel {
  readonly id = "foxy";
  private readonly active = new Map<string, InteractionRequest>();

  constructor(
    private readonly deps: FoxyChannelDeps,
    private readonly showChannel: string,
    private readonly dismissChannel: string,
  ) {}

  hasActive(): boolean {
    return this.active.size > 0;
  }

  /**
   * The interaction the bubble should currently show — the most recently
   * rendered active request (Map preserves insertion order). Used to
   * re-hydrate the renderer after a window recreate (Windows transparent
   * windows are destroyed + rebuilt on resize, wiping renderer state), the
   * same way permissions are re-fetched on mount.
   */
  getActive(): InteractionRequest | null {
    let latest: InteractionRequest | null = null;
    for (const req of this.active.values()) latest = req;
    return latest;
  }

  render(req: InteractionRequest): void {
    this.active.set(req.id, req);
    this.deps.send(this.showChannel, req);
    this.deps.refreshAlert();
  }

  dismiss(id: string): void {
    if (!this.active.has(id)) return;
    this.active.delete(id);
    this.deps.send(this.dismissChannel, id);
    this.deps.refreshAlert();
  }
}
