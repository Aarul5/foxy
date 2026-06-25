// Foxy — interaction layer public API.
export { InteractionBroker, interactionBroker } from "./broker";
export { NotificationChannel } from "./notification-channel";
export type { NotificationChannelDeps } from "./notification-channel";
export { FoxyInteractionChannel } from "./foxy-channel";
export type { FoxyChannelDeps } from "./foxy-channel";
export type {
  InteractionKind,
  RiskClass,
  InteractionOption,
  InteractionRequest,
  InteractionChannel,
  PresentInput,
  AskInput,
  ConfirmInput,
} from "./broker";
