// Foxy — channel-agnostic interaction broker.
//
// The load-bearing voice-readiness seam (AGENT-PLAN §11). Agent features
// surface to the user through present()/ask()/confirm() rather than touching
// the GUI directly. Each request is routed to every registered channel
// (NotchChannel today; a VoiceChannel later); whichever modality the user
// responds through calls resolve(id, choiceId) and the single pending promise
// settles — so a spoken "approve" is identical to a button click, with no
// change to callers.
//
// Pure (no Electron / no DB) and side-effect-free on import — fully unit
// testable; channels are injected.

import { randomUUID } from "crypto";

export type InteractionKind = "present" | "ask" | "confirm";
export type RiskClass = "read" | "write" | "destructive" | "sensitive";

export interface InteractionOption {
  id: string;
  label: string;
}

export interface InteractionRequest {
  id: string;
  kind: InteractionKind;
  /** Visual title (GUI). */
  title?: string;
  /** Visual body (GUI). */
  body?: string;
  /** Spoken form (TTS) — concise, context-rich, distinct from the visual text. */
  speakable: string;
  /** Choices for an 'ask'. */
  options?: InteractionOption[];
  risk?: RiskClass;
  source?: string;
  /** Optional path/URL for a "detailed view" (e.g. a prep .md artifact). */
  link?: string;
}

/** A modality (notch UI, voice, …) that can render requests and report responses. */
export interface InteractionChannel {
  readonly id: string;
  render(req: InteractionRequest): void;
  dismiss(id: string): void;
}

export interface PresentInput {
  title?: string;
  body?: string;
  speakable: string;
  source?: string;
  link?: string;
}
export interface AskInput {
  title?: string;
  body?: string;
  speakable: string;
  options: InteractionOption[];
  risk?: RiskClass;
  source?: string;
  /** Optional path/URL for a "detailed view" (e.g. a prep .md artifact). */
  link?: string;
  /** If set with defaultOptionId, the request auto-resolves after this long. */
  timeoutMs?: number;
  defaultOptionId?: string;
}
export interface ConfirmInput {
  title?: string;
  body?: string;
  speakable: string;
  risk?: RiskClass;
  source?: string;
  timeoutMs?: number;
  /** Value used if the timeout fires (default: deny — fail-closed). */
  defaultValue?: boolean;
}

interface Pending {
  resolve: (choiceId: string) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export class InteractionBroker {
  private channels = new Map<string, InteractionChannel>();
  private pending = new Map<string, Pending>();

  /** Register a channel; returns an unregister fn. */
  registerChannel(channel: InteractionChannel): () => void {
    this.channels.set(channel.id, channel);
    return () => this.channels.delete(channel.id);
  }

  hasChannel(id: string): boolean {
    return this.channels.has(id);
  }

  /** Fire-and-forget notification. Returns the request id (dismissable). */
  present(input: PresentInput): string {
    const req: InteractionRequest = {
      id: randomUUID(),
      kind: "present",
      title: input.title,
      body: input.body,
      speakable: input.speakable,
      source: input.source,
      link: input.link,
    };
    this.renderAll(req);
    return req.id;
  }

  /** Ask a multi-option question; resolves with the chosen option id. */
  ask(input: AskInput): Promise<string> {
    const req: InteractionRequest = {
      id: randomUUID(),
      kind: "ask",
      title: input.title,
      body: input.body,
      speakable: input.speakable,
      options: input.options,
      risk: input.risk,
      source: input.source,
      link: input.link,
    };
    return this.awaitResolve(req, input.timeoutMs, input.defaultOptionId);
  }

  /** Yes/no confirmation; resolves true (yes) or false (no). */
  confirm(input: ConfirmInput): Promise<boolean> {
    const req: InteractionRequest = {
      id: randomUUID(),
      kind: "confirm",
      title: input.title,
      body: input.body,
      speakable: input.speakable,
      options: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
      risk: input.risk,
      source: input.source,
    };
    const timeoutDefault =
      input.timeoutMs != null
        ? input.defaultValue === true
          ? "yes"
          : "no"
        : undefined;
    return this.awaitResolve(req, input.timeoutMs, timeoutDefault).then(
      (choice) => choice === "yes",
    );
  }

  /** Called by a channel when the user responds through that modality. */
  resolve(id: string, choiceId: string): void {
    const p = this.pending.get(id);
    if (!p) return; // unknown / already resolved
    if (p.timer) clearTimeout(p.timer);
    this.pending.delete(id);
    this.dismissAll(id);
    p.resolve(choiceId);
  }

  /** Externally cancel a request (e.g. it became irrelevant). */
  dismiss(id: string): void {
    const p = this.pending.get(id);
    if (p) {
      if (p.timer) clearTimeout(p.timer);
      this.pending.delete(id);
    }
    this.dismissAll(id);
  }

  private awaitResolve(
    req: InteractionRequest,
    timeoutMs?: number,
    defaultId?: string,
  ): Promise<string> {
    return new Promise<string>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeoutMs != null && defaultId != null) {
        timer = setTimeout(() => {
          this.pending.delete(req.id);
          this.dismissAll(req.id);
          resolve(defaultId);
        }, timeoutMs);
      }
      this.pending.set(req.id, { resolve, timer });
      this.renderAll(req);
    });
  }

  private renderAll(req: InteractionRequest): void {
    for (const ch of this.channels.values()) {
      try {
        ch.render(req);
      } catch {
        /* one bad channel must not break the others */
      }
    }
  }

  private dismissAll(id: string): void {
    for (const ch of this.channels.values()) {
      try {
        ch.dismiss(id);
      } catch {
        /* ignore */
      }
    }
  }
}

export const interactionBroker = new InteractionBroker();
