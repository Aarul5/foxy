// Foxy — InteractionChannel that surfaces broker requests via the notification
// store (Activity feed + OS toast). This is the first concrete channel, so
// broker.present() actually lands somewhere.
//
// `present` maps cleanly. `ask`/`confirm` are rendered informationally for now
// (the notification feed can't capture a choice) — interactive resolution will
// come from the notch SpeechBubble channel and, later, the voice channel. The
// addItem fn is injected so this is unit-testable without Electron.

import { InteractionChannel, InteractionRequest } from "./broker";
import { NotificationPriority } from "../../shared/types";

export interface NotificationChannelDeps {
  addItem: (input: {
    title: string;
    body?: string;
    priority?: NotificationPriority;
    color?: string;
    source?: string;
    filePath?: string;
  }) => void;
}

export class NotificationChannel implements InteractionChannel {
  readonly id = "notification";

  constructor(private readonly deps: NotificationChannelDeps) {}

  render(req: InteractionRequest): void {
    // Only spell out options when there's a genuine choice (≥2). A lone
    // dismiss/close (an acknowledge-style ask) reads as a plain notice in the
    // feed — appending "(Close)" would just be noise.
    const optionsText =
      req.options && req.options.length >= 2
        ? ` (${req.options.map((o) => o.label).join(" / ")})`
        : "";
    const body = (req.body ?? req.speakable) + optionsText;
    this.deps.addItem({
      title: req.title ?? "Foxy",
      body,
      priority:
        req.risk === "destructive" || req.risk === "sensitive"
          ? "high"
          : "normal",
      source: req.source ?? "agent",
      filePath: req.link,
    });
  }

  dismiss(_id: string): void {
    // Notifications aren't interactively dismissed from here; the interactive
    // channels (notch/voice) own dismissal of ask/confirm requests.
  }
}
