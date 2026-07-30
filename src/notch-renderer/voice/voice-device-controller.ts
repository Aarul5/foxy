import type {
  VoiceV3DeviceAck,
  VoiceV3DeviceErrorCategory,
  VoiceV3PrivacyMode,
} from "../../shared/voice-orchestration";
import {
  CAPTURE_FRAME_SAMPLES,
  type LogicalCaptureFrame,
} from "./audio-frame";
import type {
  AudioEdgeEvent,
  AudioEdgeSubscriber,
  SharedMicrophoneAudioEdge,
} from "./audio-edge";

export interface VoiceV3OwnedFrame {
  sessionId: string;
  mediaEpoch: number;
  deviceEpoch: number;
  sourceSampleStart: number;
  sourceSampleEnd: number;
  frame: LogicalCaptureFrame;
}

export interface VoiceDeviceControllerState
  extends Omit<VoiceV3DeviceAck, "schemaVersion" | "commandId" | "occurredAtMs"> {}

export interface VoiceDeviceControllerOptions {
  edge: Pick<SharedMicrophoneAudioEdge, "subscribe">;
  onEngagedFrame?: (frame: VoiceV3OwnedFrame) => void;
  onLocalFrame?: (frame: VoiceV3OwnedFrame) => void;
  onState?: (state: VoiceDeviceControllerState) => void;
  onEvent?: (event: AudioEdgeEvent) => void;
  now?: () => number;
  preRollFrames?: number;
  preRollBytes?: number;
}

/**
 * Renderer-edge owner for continuous V3 capture.
 *
 * It deliberately owns transport only. It never interprets speech and has no
 * IPC dependency, so microphone privacy remains enforceable before any future
 * semantic-turn adapter is connected.
 */
export class VoiceDeviceController {
  private lifecycle: VoiceDeviceControllerState["lifecycle"] = "closed";
  private transport: VoiceDeviceControllerState["transport"] = "stopped";
  private privacyMode: VoiceV3PrivacyMode = "muted";
  private sessionId: string | null = null;
  private mediaEpoch = 0;
  private deviceEpoch = 0;
  private highestSourceSample = 0;
  private errorCategory: VoiceV3DeviceErrorCategory | undefined;
  private unsubscribe: (() => void) | null = null;
  private subscriptionGeneration = 0;
  private preRoll: LogicalCaptureFrame[] = [];
  private preRollByteLength = 0;
  private readonly now: () => number;
  private readonly maxPreRollFrames: number;
  private readonly maxPreRollBytes: number;

  constructor(private readonly options: VoiceDeviceControllerOptions) {
    this.now = options.now ?? Date.now;
    this.maxPreRollFrames = Math.max(1, options.preRollFrames ?? 25);
    this.maxPreRollBytes = Math.max(
      CAPTURE_FRAME_SAMPLES * Float32Array.BYTES_PER_ELEMENT,
      options.preRollBytes ??
        25 * CAPTURE_FRAME_SAMPLES * Float32Array.BYTES_PER_ELEMENT,
    );
  }

  async openSession(
    sessionId: string,
    privacyMode: Exclude<VoiceV3PrivacyMode, "muted"> | "muted" = "engaged",
  ): Promise<VoiceDeviceControllerState> {
    const normalizedSessionId = sessionId.trim();
    if (!normalizedSessionId || normalizedSessionId.length > 160) {
      throw new Error("a bounded session id is required");
    }
    if (this.sessionId !== normalizedSessionId || this.lifecycle !== "open") {
      this.stopTransport();
      this.sessionId = normalizedSessionId;
      this.mediaEpoch++;
      this.deviceEpoch = 0;
      this.highestSourceSample = 0;
      this.errorCategory = undefined;
      this.lifecycle = "open";
      this.clearPreRoll();
    }
    await this.setPrivacyMode(privacyMode);
    return this.snapshot();
  }

  async setPrivacyMode(
    privacyMode: VoiceV3PrivacyMode,
  ): Promise<VoiceDeviceControllerState> {
    if (
      privacyMode !== "muted" &&
      privacyMode !== "local_monitor" &&
      privacyMode !== "engaged"
    ) {
      throw new Error("invalid microphone privacy mode");
    }
    const prior = this.privacyMode;
    this.privacyMode = privacyMode;
    if (privacyMode === "muted") {
      this.stopTransport();
      this.clearPreRoll();
      this.publishState();
      return this.snapshot();
    }
    if (!this.sessionId) {
      this.privacyMode = "muted";
      throw new Error("cannot open microphone transport without a session");
    }
    if (prior === "local_monitor" && privacyMode === "engaged") {
      // Audio observed before explicit engaged consent cannot become pre-roll.
      this.clearPreRoll();
    }
    this.lifecycle = "open";
    this.errorCategory = undefined;
    await this.startTransport();
    this.publishState();
    return this.snapshot();
  }

  mute(): VoiceDeviceControllerState {
    this.privacyMode = "muted";
    this.stopTransport();
    this.clearPreRoll();
    this.publishState();
    return this.snapshot();
  }

  kill(_reason = "operator-kill"): VoiceDeviceControllerState {
    this.privacyMode = "muted";
    this.lifecycle = "closed";
    this.errorCategory = undefined;
    this.stopTransport();
    this.clearPreRoll();
    this.sessionId = null;
    this.publishState();
    return this.snapshot();
  }

  snapshot(): VoiceDeviceControllerState {
    return {
      sessionId: this.sessionId,
      lifecycle: this.lifecycle,
      transport: this.transport,
      privacyMode: this.privacyMode,
      mediaEpoch: this.mediaEpoch,
      deviceEpoch: this.deviceEpoch,
      highestSourceSample: this.highestSourceSample,
      ...(this.errorCategory ? { errorCategory: this.errorCategory } : {}),
    };
  }

  /**
   * Returns defensive copies only for an engaged session. Local-monitor audio
   * is intentionally unobservable to callers that could later send it.
   */
  snapshotPreRoll(): LogicalCaptureFrame[] {
    if (this.privacyMode !== "engaged" || this.lifecycle !== "open") return [];
    return this.preRoll.map(cloneFrame);
  }

  private async startTransport(): Promise<void> {
    if (this.unsubscribe || this.transport === "live") return;
    if (this.transport === "starting") return;
    const generation = ++this.subscriptionGeneration;
    this.transport = "starting";
    this.publishState();
    const subscriber: AudioEdgeSubscriber = {
      onFrame: (frame) => this.handleFrame(frame, generation),
      onEvent: (event) => this.handleEvent(event, generation),
    };
    try {
      const release = await this.options.edge.subscribe(subscriber);
      if (
        generation !== this.subscriptionGeneration ||
        this.privacyMode === "muted" ||
        this.lifecycle !== "open"
      ) {
        release();
        return;
      }
      this.unsubscribe = release;
      this.transport = "live";
      this.publishState();
    } catch {
      if (generation !== this.subscriptionGeneration) return;
      this.failClosed("capture-start-failed");
    }
  }

  private stopTransport(): void {
    this.subscriptionGeneration++;
    const release = this.unsubscribe;
    this.unsubscribe = null;
    this.transport = "stopped";
    release?.();
  }

  private handleFrame(
    frame: LogicalCaptureFrame,
    generation: number,
  ): void {
    if (
      generation !== this.subscriptionGeneration ||
      this.lifecycle !== "open" ||
      this.privacyMode === "muted" ||
      !this.sessionId
    ) {
      return;
    }
    const sourceSampleStart = this.highestSourceSample;
    const sourceSampleEnd = sourceSampleStart + frame.data.length;
    this.highestSourceSample = sourceSampleEnd;
    const owned: VoiceV3OwnedFrame = {
      sessionId: this.sessionId,
      mediaEpoch: this.mediaEpoch,
      deviceEpoch: this.deviceEpoch,
      sourceSampleStart,
      sourceSampleEnd,
      frame: cloneFrame(frame),
    };
    this.pushPreRoll(owned.frame);
    this.options.onLocalFrame?.(cloneOwnedFrame(owned));
    if (this.privacyMode === "engaged") {
      this.options.onEngagedFrame?.(cloneOwnedFrame(owned));
    }
  }

  private handleEvent(event: AudioEdgeEvent, generation: number): void {
    if (generation !== this.subscriptionGeneration) return;
    this.options.onEvent?.(event);
    if (event.type === "device-change") {
      this.deviceEpoch++;
      this.highestSourceSample = 0;
      this.clearPreRoll();
      this.publishState();
      return;
    }
    if (
      event.type === "permission-denied" ||
      event.type === "permission-revoked" ||
      event.type === "device-removed" ||
      event.type === "processor-error"
    ) {
      this.failClosed(event.type);
    }
  }

  private failClosed(errorCategory: VoiceV3DeviceErrorCategory): void {
    this.errorCategory = errorCategory;
    this.privacyMode = "muted";
    this.lifecycle = "faulted";
    this.stopTransport();
    this.clearPreRoll();
    this.publishState();
  }

  private pushPreRoll(frame: LogicalCaptureFrame): void {
    const copy = cloneFrame(frame);
    while (
      this.preRoll.length > 0 &&
      (this.preRoll.length >= this.maxPreRollFrames ||
        this.preRollByteLength + copy.data.byteLength > this.maxPreRollBytes)
    ) {
      const removed = this.preRoll.shift()!;
      this.preRollByteLength -= removed.data.byteLength;
    }
    if (
      this.preRoll.length >= this.maxPreRollFrames ||
      this.preRollByteLength + copy.data.byteLength > this.maxPreRollBytes
    ) {
      return;
    }
    this.preRoll.push(copy);
    this.preRollByteLength += copy.data.byteLength;
  }

  private clearPreRoll(): void {
    this.preRoll = [];
    this.preRollByteLength = 0;
  }

  private publishState(): void {
    this.options.onState?.(this.snapshot());
  }
}

function cloneFrame(frame: LogicalCaptureFrame): LogicalCaptureFrame {
  return { ...frame, data: new Float32Array(frame.data) };
}

function cloneOwnedFrame(frame: VoiceV3OwnedFrame): VoiceV3OwnedFrame {
  return { ...frame, frame: cloneFrame(frame.frame) };
}
