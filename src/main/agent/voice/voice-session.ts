import {
  InteractionChannel,
  InteractionRequest,
} from "../../interaction/broker";
import { routeUtterance } from "./router";
import { matchFastLocalIntent, matchYesNo } from "./intents";
import type { FastLocalIntentId } from "./intents";
import { isVoiceGenerationSupersededError } from "./orchestration/generation-quarantine";
import { parseCompatibilityProposal } from "./tools/compatibility-proposal";
import type {
  AuthorizedVoiceToolInvocation,
  VoiceToolProposalDisplay,
} from "./tools/types";

export interface StreamingSpeech {
  feed(text: string, msgIndex: number): void;
  finish(): Promise<{ confirm: string | null }>;
  abort(): void;
}

export interface VoiceSessionDeps {
  speak: (text: string, outOfBand?: boolean, thenRecord?: boolean) => void;
  stopSpeaking: () => void;
  /** Start a streamed speech turn (Kokoro pipeline). Optional — without it
   *  (or without brain.askStream) converse falls back to the batch path.
   *  outOfBand: the turn didn't run the renderer mic flow (wake ride-along),
   *  so the idle-guard must not drop its audio. */
  speakStream?: (outOfBand?: boolean, followUp?: boolean) => StreamingSpeech;
  permissions: {
    hasPending: () => boolean;
    approveSelected: () => void;
    denySelected: () => void;
    deferSelected: () => void;
  };
  resolve: (id: string, choiceId: string) => void; // broker.resolve
  /** Day-scoped persisted conversation id (settings-backed). */
  persistedSession?: {
    get(): { id?: string; date?: string };
    set(id: string, date: string): void;
  };
  /** Injectable local-date (YYYY-MM-DD) for tests. */
  today?: () => string;
  /** Injectable local clock for deterministic fast-intent tests. */
  now?: () => Date;
  onFastIntent?: (intent: FastLocalIntentId) => void;
  brain: {
    ask: (
      text: string,
      sessionId?: string,
      model?: string,
      authorization?: AuthorizedVoiceToolInvocation,
    ) => Promise<{ text: string; sessionId?: string }>;
    askStream?: (
      text: string,
      sessionId: string | undefined,
      model: string | undefined,
      authorization: AuthorizedVoiceToolInvocation | undefined,
      onDelta: (text: string, msgIndex: number) => void,
    ) => Promise<{ text: string; sessionId?: string }>;
    /** Kill an in-flight turn (barge-in). */
    abort?: () => void;
  };
  tools?: {
    stageProposal: (raw: string) => VoiceToolProposalDisplay;
    approveActive: (requestId: string) => AuthorizedVoiceToolInvocation;
    declineActive: (requestId?: string) => boolean;
    invalidateActive: (reason: string) => void;
  };
}

/** The voice modality as an InteractionBroker channel: speaks alerts, and
 *  turns spoken utterances into in-app actions or a conversational turn. */
export class VoiceSession implements InteractionChannel {
  readonly id = "voice";
  private active: InteractionRequest | null = null;
  private sessionId: string | undefined;
  private aborting = false;
  // A write the brain proposed and is waiting on a spoken yes/no for.
  private pendingConfirm: VoiceToolProposalDisplay | null = null;
  // Current utterance came from outside the mic flow (wake ride-along) — all
  // speech this turn must bypass the renderer's idle guard.
  private oobTurn = false;
  // V3 engaged sessions keep listening on the continuous media edge. They
  // must not reopen the legacy record/submit controller after each reply.
  private followUpTurn = true;
  private activeStream: StreamingSpeech | null = null;
  // The current sessionId came from disk, not this run — if its first turn
  // fails, drop it and retry fresh (a dead CLI session must not brick a turn).
  private restoredSession = false;

  constructor(private readonly deps: VoiceSessionDeps) {
    const saved = deps.persistedSession?.get();
    if (saved?.id && saved.date === this.localToday()) {
      this.sessionId = saved.id;
      this.restoredSession = true;
    }
  }

  private localToday(): string {
    if (this.deps.today) return this.deps.today();
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  private saveSession(id: string): void {
    this.deps.persistedSession?.set(id, this.localToday());
    this.restoredSession = false;
  }

  render(req: InteractionRequest): void {
    if (req.options && req.options.length) this.active = req;
    // Spoken alerts with options expect a spoken answer — open the mic after.
    this.deps.speak(req.speakable, false, !!(req.options && req.options.length));
  }
  dismiss(id: string): void {
    if (this.active?.id === id) this.active = null;
  }

  hasPendingConfirmation(): boolean {
    return this.pendingConfirm !== null;
  }

  async handleUtterance(
    text: string,
    opts?: { outOfBand?: boolean; followUp?: boolean },
  ): Promise<void> {
    this.oobTurn = !!opts?.outOfBand;
    this.followUpTurn = opts?.followUp !== false;
    // A write is awaiting confirmation — this utterance is the yes/no for it.
    if (this.pendingConfirm) {
      await this.resolveConfirm(text);
      return;
    }
    const decision = routeUtterance(text, {
      hasPendingPermission: this.deps.permissions.hasPending(),
      activeRequest: this.active,
    });
    switch (decision.kind) {
      case "stop":
        this.aborting = true;
        this.deps.tools?.invalidateActive("spoken-stop");
        this.deps.brain.abort?.();
        this.activeStream?.abort();
        this.activeStream = null;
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
        // No spoken reply for an alert answer — tell the channel the turn is
        // over so a voice client returns to idle.
        this.deps.stopSpeaking();
        return;
      }
      case "converse": {
        this.aborting = false;
        const local = matchFastLocalIntent(
          text,
          this.deps.now?.() ?? new Date(),
        );
        if (local) {
          this.deps.onFastIntent?.(local.id);
          // Preserve normal conversational follow-up behavior while avoiding
          // any model/MCP process for facts already owned by the device.
          this.deps.speak(local.response, this.oobTurn, true);
          return;
        }
        await this.converse(text, decision.model, undefined);
        return;
      }
    }
  }

  /** Resolve a pending write proposal from the user's spoken yes/no. */
  private async resolveConfirm(text: string): Promise<void> {
    const answer = matchYesNo(text);
    if (answer === "no") {
      const pending = this.pendingConfirm;
      this.pendingConfirm = null;
      this.deps.tools?.declineActive(pending?.requestId);
      this.deps.speak("Okay, cancelled.", this.oobTurn);
      return;
    }
    if (answer === "yes") {
      const pending = this.pendingConfirm;
      this.pendingConfirm = null;
      this.aborting = false;
      if (
        !pending?.structured ||
        !pending.requestId ||
        !this.deps.tools ||
        pending.approvalModality !== "voice"
      ) {
        this.deps.speak(
          pending?.approvalModality === "visual"
            ? "That action needs visual review in Foxy. I didn't run it."
            : "I can't safely run that action without an exact structured request.",
          this.oobTurn,
        );
        return;
      }
      try {
        const authorization = this.deps.tools.approveActive(pending.requestId);
        await this.converse("", "sonnet", authorization);
      } catch {
        this.deps.speak(
          "That approval expired or no longer matches. I didn't run it.",
          this.oobTurn,
        );
      }
      return;
    }
    // Neither yes nor no → treat it as a fresh request.
    const pending = this.pendingConfirm;
    this.pendingConfirm = null;
    this.deps.tools?.declineActive(pending?.requestId);
    await this.handleUtterance(text);
  }

  /** One conversational turn: streamed when wired, batch otherwise. A stream
   *  failure that wasn't a barge-in gets ONE batch retry. */
  private async converse(
    text: string,
    model: string | undefined,
    authorization: AuthorizedVoiceToolInvocation | undefined,
  ): Promise<void> {
    const canStream = !!(this.deps.speakStream && this.deps.brain.askStream);
    if (!canStream) {
      await this.converseBatch(text, model, authorization);
      return;
    }
    const stream = this.deps.speakStream!(this.oobTurn, this.followUpTurn);
    this.activeStream = stream;
    try {
      const reply = await this.deps.brain.askStream!(
        text,
        this.sessionId,
        model,
        authorization,
        (t, m) => stream.feed(t, m),
      );
      if (reply.sessionId) {
        this.sessionId = reply.sessionId;
        this.saveSession(reply.sessionId);
      }
      const { confirm } = await stream.finish();
      if (confirm) {
        const display = this.stageProposal(confirm);
        if (!display.denialReason || !display.structured) {
          this.pendingConfirm = display;
        }
        this.deps.speak(
          display.preview,
          this.oobTurn,
          this.pendingConfirm !== null,
        );
      }
    } catch (error) {
      stream.abort();
      // A non-cancellable tool/provider may settle after barge-in. Generation
      // quarantine is intentional cancellation, never a reason to retry or
      // speak an error into the replacement turn.
      if (isVoiceGenerationSupersededError(error)) return;
      if (!this.aborting && this.restoredSession) {
        this.restoredSession = false;
        this.sessionId = undefined;
        await this.converse(text, model, authorization);
        return;
      }
      // Never retry an authorized write: the external outcome may be unknown.
      if (!this.aborting && authorization) {
        this.deps.speak(
          "I couldn't verify whether that action finished, so I won't retry it.",
          this.oobTurn,
        );
      } else if (!this.aborting) {
        await this.converseBatch(text, model, undefined);
      }
    } finally {
      if (this.activeStream === stream) this.activeStream = null;
    }
  }

  /** Today's non-streaming turn — also the streaming path's fallback. */
  private async converseBatch(
    text: string,
    model: string | undefined,
    authorization: AuthorizedVoiceToolInvocation | undefined,
  ): Promise<void> {
    try {
      const reply = await this.deps.brain.ask(
        text,
        this.sessionId,
        model,
        authorization,
      );
      if (reply.sessionId) {
        this.sessionId = reply.sessionId;
        this.saveSession(reply.sessionId);
      }
      // [CONFIRM] <desc> → the brain wants to do a write; speak the proposal
      // and wait for a spoken yes/no instead of saying it verbatim.
      const proposal = reply.text.match(/^\s*\[CONFIRM\]\s*([\s\S]*)$/);
      if (proposal) {
        const display = this.stageProposal(proposal[1]);
        if (!display.denialReason || !display.structured) {
          this.pendingConfirm = display;
        }
        this.deps.speak(
          display.preview,
          this.oobTurn,
          this.pendingConfirm !== null,
        );
      } else {
        this.deps.speak(reply.text, this.oobTurn);
      }
    } catch (error) {
      // Aborted (barge-in) → stay silent; a real failure → brief apology.
      if (
        !this.aborting &&
        !authorization &&
        !isVoiceGenerationSupersededError(error)
      ) {
        this.deps.speak("Sorry, I had trouble with that.", this.oobTurn);
      }
    }
  }

  private stageProposal(raw: string): VoiceToolProposalDisplay {
    if (this.deps.tools) return this.deps.tools.stageProposal(raw);
    try {
      const parsed = parseCompatibilityProposal(raw);
      return parsed.structured
        ? {
            preview: "I can't safely run that action without the tool policy router.",
            structured: true,
            denialReason: "tool-router-unavailable",
          }
        : { preview: parsed.preview, structured: false };
    } catch {
      return {
        preview: "I can't safely understand that action.",
        structured: true,
        denialReason: "invalid-proposal",
      };
    }
  }
}
