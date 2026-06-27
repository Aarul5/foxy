import {
  InteractionChannel,
  InteractionRequest,
} from "../../interaction/broker";
import { routeUtterance } from "./router";

export interface VoiceSessionDeps {
  speak: (text: string) => void;
  stopSpeaking: () => void;
  permissions: {
    hasPending: () => boolean;
    approveSelected: () => void;
    denySelected: () => void;
    deferSelected: () => void;
  };
  resolve: (id: string, choiceId: string) => void; // broker.resolve
  brain: {
    ask: (
      text: string,
      sessionId?: string,
    ) => Promise<{ text: string; sessionId?: string }>;
  };
}

/** The voice modality as an InteractionBroker channel: speaks alerts, and
 *  turns spoken utterances into in-app actions or a conversational turn. */
export class VoiceSession implements InteractionChannel {
  readonly id = "voice";
  private active: InteractionRequest | null = null;
  private sessionId: string | undefined;

  constructor(private readonly deps: VoiceSessionDeps) {}

  render(req: InteractionRequest): void {
    if (req.options && req.options.length) this.active = req;
    this.deps.speak(req.speakable);
  }
  dismiss(id: string): void {
    if (this.active?.id === id) this.active = null;
  }

  async handleUtterance(text: string): Promise<void> {
    const decision = routeUtterance(text, {
      hasPendingPermission: this.deps.permissions.hasPending(),
      activeRequest: this.active,
    });
    switch (decision.kind) {
      case "stop":
        this.deps.stopSpeaking();
        return;
      case "control":
        if (decision.verb === "approve")
          this.deps.permissions.approveSelected();
        else if (decision.verb === "deny") this.deps.permissions.denySelected();
        else this.deps.permissions.deferSelected();
        this.deps.speak(
          `Okay, ${decision.verb === "approve" ? "approved" : decision.verb === "deny" ? "denied" : "deferred"}.`,
        );
        return;
      case "resolve": {
        const id = decision.id;
        this.active = null;
        this.deps.resolve(id, decision.choiceId);
        return;
      }
      case "converse": {
        const reply = await this.deps.brain.ask(text, this.sessionId);
        if (reply.sessionId) this.sessionId = reply.sessionId;
        this.deps.speak(reply.text);
        return;
      }
    }
  }
}
