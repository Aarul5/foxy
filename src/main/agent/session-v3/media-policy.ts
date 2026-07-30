import type {
  VoiceV3DeviceAck,
  VoiceV3DeviceCommand,
  VoiceV3PrivacyMode,
} from "../../../shared/voice-orchestration";

export interface VoiceV3MediaPolicyOptions {
  now?: () => number;
  createId: () => string;
}

/**
 * Pure authority for renderer microphone commands. Settings enablement opens a
 * new engaged session, while an explicit kill remains closed until an explicit
 * engaged privacy command creates another session.
 */
export class VoiceV3MediaPolicy {
  private readonly now: () => number;
  private commandSequence = 0;
  private eligible = false;
  private killed = false;
  private sessionId: string | null = null;
  private command: VoiceV3DeviceCommand;

  constructor(private readonly options: VoiceV3MediaPolicyOptions) {
    this.now = options.now ?? Date.now;
    this.command = this.build("closed", "muted", "continuous-media-disabled");
  }

  sync(eligible: boolean, reason = "settings-sync"): VoiceV3DeviceCommand {
    if (eligible === this.eligible) return this.current();
    this.eligible = eligible;
    if (!eligible) {
      this.killed = false;
      this.command = this.build("closed", "muted", reason);
      this.sessionId = null;
      return this.current();
    }
    this.killed = false;
    this.sessionId = this.options.createId();
    this.command = this.build("open", "engaged", reason);
    return this.current();
  }

  setPrivacy(
    privacyMode: VoiceV3PrivacyMode,
    reason = "explicit-privacy-control",
  ): VoiceV3DeviceCommand {
    if (!this.eligible) throw new Error("continuous media is disabled");
    if (privacyMode === "engaged" && (this.killed || !this.sessionId)) {
      this.sessionId = this.options.createId();
      this.killed = false;
    }
    this.command = this.build(
      this.killed ? "closed" : "open",
      this.killed ? "muted" : privacyMode,
      reason,
    );
    return this.current();
  }

  kill(reason = "operator-kill"): VoiceV3DeviceCommand {
    this.killed = true;
    this.command = this.build("closed", "muted", boundedReason(reason));
    return this.current();
  }

  current(): VoiceV3DeviceCommand {
    return { ...this.command };
  }

  private build(
    desired: VoiceV3DeviceCommand["desired"],
    privacyMode: VoiceV3PrivacyMode,
    reason: string,
  ): VoiceV3DeviceCommand {
    return {
      schemaVersion: 3,
      commandId: `media-${++this.commandSequence}-${this.options.createId()}`,
      sessionId: this.sessionId,
      desired,
      privacyMode,
      occurredAtMs: this.now(),
      reason: boundedReason(reason),
    };
  }
}

export function parseVoiceV3PrivacyMode(
  value: unknown,
): VoiceV3PrivacyMode | undefined {
  return value === "muted" ||
    value === "local_monitor" ||
    value === "engaged"
    ? value
    : undefined;
}

/** Rejects content and unbounded fields at the renderer/main trust boundary. */
export function sanitizeVoiceV3DeviceAck(
  value: unknown,
): VoiceV3DeviceAck | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  const privacyMode = parseVoiceV3PrivacyMode(input.privacyMode);
  const lifecycle =
    input.lifecycle === "closed" ||
    input.lifecycle === "open" ||
    input.lifecycle === "faulted"
      ? input.lifecycle
      : undefined;
  const transport =
    input.transport === "stopped" ||
    input.transport === "starting" ||
    input.transport === "live"
      ? input.transport
      : undefined;
  const errorCategory =
    input.errorCategory === undefined
      ? undefined
      : input.errorCategory === "permission-denied" ||
          input.errorCategory === "permission-revoked" ||
          input.errorCategory === "device-removed" ||
          input.errorCategory === "processor-error" ||
          input.errorCategory === "capture-start-failed"
        ? input.errorCategory
        : null;
  if (
    input.schemaVersion !== 3 ||
    typeof input.commandId !== "string" ||
    !input.commandId ||
    input.commandId.length > 200 ||
    !(
      input.sessionId === null ||
      (typeof input.sessionId === "string" && input.sessionId.length <= 160)
    ) ||
    !privacyMode ||
    !lifecycle ||
    !transport ||
    !boundedInteger(input.mediaEpoch) ||
    !boundedInteger(input.deviceEpoch) ||
    !boundedInteger(input.highestSourceSample) ||
    !boundedInteger(input.occurredAtMs) ||
    errorCategory === null
  ) {
    return undefined;
  }
  return {
    schemaVersion: 3,
    commandId: input.commandId,
    sessionId: input.sessionId as string | null,
    lifecycle,
    transport,
    privacyMode,
    mediaEpoch: input.mediaEpoch as number,
    deviceEpoch: input.deviceEpoch as number,
    highestSourceSample: input.highestSourceSample as number,
    occurredAtMs: input.occurredAtMs as number,
    ...(errorCategory ? { errorCategory } : {}),
  };
}

function boundedInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function boundedReason(value: unknown): string {
  const reason = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return reason || "unspecified";
}
