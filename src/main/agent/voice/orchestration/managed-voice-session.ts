import type {
  InteractionChannel,
  InteractionRequest,
} from "../../../interaction/broker";
import type { VoiceSession } from "../voice-session";
import type { ConversationManager, LegacyTurnOptions } from "./conversation-manager";

/** Compatibility facade: the legacy session remains the behavior adapter. */
export class ManagedVoiceSession implements InteractionChannel {
  readonly id = "voice";

  constructor(
    private readonly legacy: VoiceSession,
    private readonly manager: ConversationManager,
    private readonly orchestrationEnabled: () => boolean,
  ) {}

  render(request: InteractionRequest): void {
    this.legacy.render(request);
  }

  dismiss(id: string): void {
    this.legacy.dismiss(id);
  }

  async handleUtterance(text: string, options?: LegacyTurnOptions): Promise<void> {
    if (!this.orchestrationEnabled()) {
      await this.legacy.handleUtterance(text, options);
      return;
    }
    // A yes/no resolves the permission object bound to the proposal turn. It
    // must not silently create a new turn identity before validation.
    if (this.legacy.hasPendingConfirmation?.()) {
      await this.legacy.handleUtterance(text, options);
      return;
    }
    await this.manager.runLegacyTurn(text, options, () =>
      this.legacy.handleUtterance(text, options),
    );
  }
}
