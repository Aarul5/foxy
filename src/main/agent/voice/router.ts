import {
  matchStop,
  matchPermissionVerb,
  matchOption,
  pickVoiceModel,
  Option,
  VoiceModel,
} from "./intents";

export interface RouterCtx {
  hasPendingPermission: boolean;
  activeRequest: { id: string; options?: Option[] } | null;
}
export type RouterDecision =
  | { kind: "stop" }
  | { kind: "control"; verb: "approve" | "deny" | "defer" }
  | { kind: "resolve"; id: string; choiceId: string }
  | { kind: "converse"; model: VoiceModel };

/** Decide what to do with a spoken utterance. Pure. Precedence: stop →
 *  pending-permission verb → active-request option → converse. */
export function routeUtterance(text: string, ctx: RouterCtx): RouterDecision {
  if (matchStop(text)) return { kind: "stop" };
  if (ctx.hasPendingPermission) {
    const verb = matchPermissionVerb(text);
    if (verb) return { kind: "control", verb };
  }
  if (ctx.activeRequest?.options?.length) {
    const choiceId = matchOption(text, ctx.activeRequest.options);
    if (choiceId)
      return { kind: "resolve", id: ctx.activeRequest.id, choiceId };
  }
  return { kind: "converse", model: pickVoiceModel(text) };
}
