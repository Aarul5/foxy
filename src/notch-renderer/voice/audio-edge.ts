import {
  CAPTURE_FRAME_MS,
  CAPTURE_FRAME_SAMPLES,
  CAPTURE_SAMPLE_RATE,
  type LogicalCaptureFrame,
} from "./audio-frame";
import type { AdaptiveEndpointHints } from "./endpoint";
import type { VoiceCaptureAudioFrame } from "../../shared/voice-orchestration";
import {
  acquireRoutedMicrophone,
  type MicrophoneRouting,
} from "./audio-device-routing";

export type AudioEdgeEvent =
  | { type: "permission-denied" }
  | { type: "permission-revoked" }
  | { type: "device-change" }
  | {
      type: "device-profile";
      echoCancellation: boolean;
      headset: boolean;
      routing: MicrophoneRouting;
      deviceLabel?: string;
    }
  | { type: "device-removed" }
  | { type: "processor-error" }
  | { type: "clipping"; clippedSamples: number; sequence: number }
  | { type: "dropped-frames"; count: number; source: "worklet" | "buffer" };

export interface AudioEdgeSubscriber {
  onFrame(frame: LogicalCaptureFrame): void;
  onEvent?(event: AudioEdgeEvent): void;
}

interface WorkletFrameMessage {
  type: "frame";
  sequence: number;
  timestampMs: number;
  durationMs: number;
  sampleRate: number;
  channels: number;
  rms: number;
  clippedSamples: number;
  droppedFrames: number;
  data: ArrayBuffer;
}

interface AudioEdgeDependencies {
  mediaDevices?: MediaDevices;
  permissions?: Permissions;
  createContext?: () => AudioContext;
  createNode?: (context: AudioContext) => AudioWorkletNode;
  workletUrl?: string;
  /** Deterministic debounce override for device-change tests. */
  deviceChangeDelayMs?: number;
}

export interface BoundedAudioFrameBufferOptions {
  maxFrames?: number;
  maxBytes?: number;
}

export class BoundedAudioFrameBuffer {
  private frames: LogicalCaptureFrame[] = [];
  private bytes = 0;
  private droppedFrames = 0;
  private readonly maxFrames: number;
  private readonly maxBytes: number;

  constructor(options: BoundedAudioFrameBufferOptions = {}) {
    this.maxFrames = Math.max(1, options.maxFrames ?? 3_000);
    this.maxBytes = Math.max(
      CAPTURE_FRAME_SAMPLES * Float32Array.BYTES_PER_ELEMENT,
      options.maxBytes ?? 4_194_304,
    );
  }

  push(frame: LogicalCaptureFrame): boolean {
    const frameBytes = frame.data.byteLength;
    if (
      frame.data.length !== CAPTURE_FRAME_SAMPLES ||
      this.frames.length >= this.maxFrames ||
      this.bytes + frameBytes > this.maxBytes
    ) {
      this.droppedFrames++;
      return false;
    }
    this.frames.push(frame);
    this.bytes += frameBytes;
    return true;
  }

  drainFrames(): LogicalCaptureFrame[] {
    const frames = this.frames;
    this.frames = [];
    this.bytes = 0;
    return frames;
  }

  toFloat32Array(): Float32Array {
    const samples = this.frames.reduce((total, frame) => total + frame.data.length, 0);
    const pcm = new Float32Array(samples);
    let offset = 0;
    for (const frame of this.frames) {
      pcm.set(frame.data, offset);
      offset += frame.data.length;
    }
    return pcm;
  }

  clear(): void {
    this.frames = [];
    this.bytes = 0;
    this.droppedFrames = 0;
  }

  stats(): { frames: number; bytes: number; droppedFrames: number } {
    return {
      frames: this.frames.length,
      bytes: this.bytes,
      droppedFrames: this.droppedFrames,
    };
  }
}

/** One transferable AudioWorklet edge shared by wake and foreground capture. */
export class SharedMicrophoneAudioEdge {
  private readonly subscribers = new Map<number, AudioEdgeSubscriber>();
  private nextSubscriberId = 0;
  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private mute: GainNode | null = null;
  private permissionStatus: PermissionStatus | null = null;
  private startPromise: Promise<void> | null = null;
  private lastSequence = -1;
  private lastTimestampMs = -1;
  private deviceChangeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onDeviceChange = () => {
    this.publishEvent({ type: "device-change" });
    if (this.deviceChangeTimer) clearTimeout(this.deviceChangeTimer);
    this.deviceChangeTimer = setTimeout(() => {
      this.deviceChangeTimer = null;
      void this.restartAfterDeviceChange();
    }, Math.max(0, this.deps.deviceChangeDelayMs ?? 350));
  };

  constructor(private readonly deps: AudioEdgeDependencies = {}) {}

  async subscribe(subscriber: AudioEdgeSubscriber): Promise<() => void> {
    const id = ++this.nextSubscriberId;
    this.subscribers.set(id, subscriber);
    try {
      await this.ensureStarted();
    } catch (error) {
      this.subscribers.delete(id);
      if (!this.subscribers.size) this.stopEdge();
      throw error;
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.subscribers.delete(id);
      if (!this.subscribers.size) this.stopEdge();
    };
  }

  isRunning(): boolean {
    return this.context !== null && this.stream !== null && this.node !== null;
  }

  private async ensureStarted(): Promise<void> {
    if (this.isRunning()) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startEdge().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startEdge(): Promise<void> {
    const mediaDevices = this.deps.mediaDevices ?? navigator.mediaDevices;
    try {
      const acquired = await acquireRoutedMicrophone(mediaDevices, {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      });
      this.stream = acquired.stream;
      this.inputRouting = acquired.routing;
      this.inputIsHeadset = acquired.headset;
    } catch (error) {
      this.publishEvent({ type: "permission-denied" });
      throw error;
    }
    try {
      const context = this.deps.createContext?.() ??
        new AudioContext({ latencyHint: "interactive" });
      this.context = context;
      const workletUrl =
        this.deps.workletUrl ??
        new URL("voice-capture-worklet.js", document.baseURI).toString();
      await context.audioWorklet.addModule(workletUrl);
      this.source = context.createMediaStreamSource(this.stream);
      this.node =
        this.deps.createNode?.(context) ??
        new AudioWorkletNode(context, "foxy-capture-processor");
      this.mute = context.createGain();
      this.mute.gain.value = 0;
      this.node.port.onmessage = (event: MessageEvent<unknown>) =>
        this.handleWorkletMessage(event.data);
      this.node.onprocessorerror = () =>
        this.publishEvent({ type: "processor-error" });
      this.source.connect(this.node);
      this.node.connect(this.mute);
      this.mute.connect(context.destination);
      mediaDevices.addEventListener?.("devicechange", this.onDeviceChange);
      for (const track of this.stream.getTracks()) {
        track.addEventListener("ended", () =>
          this.publishEvent({ type: "device-removed" }),
        );
      }
      const audioTrack = this.stream.getAudioTracks?.()[0] ?? this.stream.getTracks()[0];
      const applied = audioTrack?.getSettings?.() ?? {};
      this.publishEvent({
        type: "device-profile",
        echoCancellation: applied.echoCancellation === true,
        headset: this.inputIsHeadset,
        routing: this.inputRouting,
        deviceLabel: audioTrack?.label || undefined,
      });
      const permissions = this.deps.permissions ?? navigator.permissions;
      if (permissions?.query) {
        try {
          this.permissionStatus = await permissions.query({
            name: "microphone" as PermissionName,
          });
          this.permissionStatus.onchange = () => {
            if (this.permissionStatus?.state === "denied")
              this.publishEvent({ type: "permission-revoked" });
          };
        } catch {
          // Chromium versions without a microphone Permissions entry still work.
        }
      }
    } catch (error) {
      this.stopEdge();
      throw error;
    }
  }

  private handleWorkletMessage(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const message = value as Partial<WorkletFrameMessage>;
    if (
      message.type !== "frame" ||
      !Number.isSafeInteger(message.sequence) ||
      message.sequence! <= this.lastSequence ||
      typeof message.timestampMs !== "number" ||
      !Number.isFinite(message.timestampMs) ||
      message.timestampMs <= this.lastTimestampMs ||
      message.sampleRate !== CAPTURE_SAMPLE_RATE ||
      message.channels !== 1 ||
      message.durationMs !== CAPTURE_FRAME_MS ||
      !(message.data instanceof ArrayBuffer) ||
      message.data.byteLength !== CAPTURE_FRAME_SAMPLES * 4 ||
      typeof message.rms !== "number" ||
      !Number.isFinite(message.rms)
    ) {
      return;
    }
    const frame: LogicalCaptureFrame = {
      sequence: message.sequence!,
      timestampMs: message.timestampMs!,
      durationMs: CAPTURE_FRAME_MS,
      sampleRate: CAPTURE_SAMPLE_RATE,
      channels: 1,
      rms: Math.max(0, message.rms),
      clippedSamples: Math.max(0, message.clippedSamples ?? 0),
      data: new Float32Array(message.data),
    };
    this.lastSequence = frame.sequence;
    this.lastTimestampMs = frame.timestampMs;
    for (const subscriber of this.subscribers.values()) {
      try {
        subscriber.onFrame(frame);
      } catch {
        // One consumer cannot stall capture for the others.
      }
    }
    if (frame.clippedSamples > 0) {
      this.publishEvent({
        type: "clipping",
        clippedSamples: frame.clippedSamples,
        sequence: frame.sequence,
      });
    }
    if ((message.droppedFrames ?? 0) > 0) {
      this.publishEvent({
        type: "dropped-frames",
        count: message.droppedFrames!,
        source: "worklet",
      });
    }
    this.node?.port.postMessage({ type: "ack", sequence: frame.sequence });
  }

  private publishEvent(event: AudioEdgeEvent): void {
    for (const subscriber of this.subscribers.values()) {
      try {
        subscriber.onEvent?.(event);
      } catch {
        // Diagnostics are isolated from capture.
      }
    }
  }

  private inputRouting: MicrophoneRouting = "system-default";
  private inputIsHeadset = false;

  private async restartAfterDeviceChange(): Promise<void> {
    if (!this.subscribers.size) return;
    this.stopEdge();
    try {
      await this.ensureStarted();
    } catch {
      this.publishEvent({ type: "device-removed" });
    }
  }

  private stopEdge(): void {
    if (this.deviceChangeTimer) clearTimeout(this.deviceChangeTimer);
    this.deviceChangeTimer = null;
    const mediaDevices = this.deps.mediaDevices ??
      (typeof navigator !== "undefined" ? navigator.mediaDevices : undefined);
    mediaDevices?.removeEventListener?.("devicechange", this.onDeviceChange);
    if (this.permissionStatus) this.permissionStatus.onchange = null;
    this.permissionStatus = null;
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.onprocessorerror = null;
    }
    try {
      this.source?.disconnect();
      this.node?.disconnect();
      this.mute?.disconnect();
      this.stream?.getTracks().forEach((track) => track.stop());
      void this.context?.close();
    } catch {
      // Teardown is best effort.
    }
    this.context = null;
    this.stream = null;
    this.source = null;
    this.node = null;
    this.mute = null;
    this.lastSequence = -1;
    this.lastTimestampMs = -1;
    this.inputRouting = "system-default";
    this.inputIsHeadset = false;
  }
}

export interface AudioWorkletCaptureOptions extends BoundedAudioFrameBufferOptions {
  edge?: SharedMicrophoneAudioEdge;
  onAudioFrame?: (frame: LogicalCaptureFrame) => void;
  onEvent?: (event: AudioEdgeEvent) => void;
  neuralVad?: { classify(samples: Float32Array): number | undefined };
}

/** Recorder-compatible bounded facade for current batch STT. */
export class AudioWorkletCapture {
  private readonly edge: SharedMicrophoneAudioEdge;
  private readonly buffer: BoundedAudioFrameBuffer;
  private unsubscribe: (() => void) | null = null;
  private startGeneration = 0;

  constructor(private readonly options: AudioWorkletCaptureOptions = {}) {
    this.edge = options.edge ?? sharedMicrophoneAudioEdge;
    this.buffer = new BoundedAudioFrameBuffer(options);
  }

  async start(
    onFrame?: (
      rms: number,
      frameMs: number,
      hints?: AdaptiveEndpointHints,
      frame?: VoiceCaptureAudioFrame,
    ) => void,
  ): Promise<void> {
    const generation = ++this.startGeneration;
    let captureSequence = 0;
    let bufferCapacityReported = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.buffer.clear();
    const unsubscribe = await this.edge.subscribe({
      onFrame: (frame) => {
        if (generation !== this.startGeneration) return;
        // The shared edge may already be running for wake/barge-in, so its
        // worklet sequence is process-wide. Each foreground capture is a new
        // trace and must start at frame zero for main-process validation.
        const captureFrame: LogicalCaptureFrame = {
          ...frame,
          sequence: captureSequence,
          timestampMs: captureSequence * CAPTURE_FRAME_MS,
        };
        captureSequence++;
        if (!this.buffer.push(captureFrame) && !bufferCapacityReported) {
          bufferCapacityReported = true;
          this.options.onEvent?.({
            type: "dropped-frames",
            count: 1,
            source: "buffer",
          });
        }
        // The bounded buffer is only the compatibility/batch copy. Reaching
        // its limit must not stop VAD or the live streaming-STT consumer.
        this.options.onAudioFrame?.(captureFrame);
        let neuralSpeechProbability: number | undefined;
        try {
          neuralSpeechProbability = this.options.neuralVad?.classify(captureFrame.data);
        } catch {
          // Optional classifier failure falls back to adaptive RMS.
        }
        onFrame?.(
          captureFrame.rms,
          captureFrame.durationMs,
          neuralSpeechProbability === undefined
            ? undefined
            : { neuralSpeechProbability },
          captureFrame,
        );
      },
      onEvent: (event) => this.options.onEvent?.(event),
    });
    if (generation !== this.startGeneration) {
      unsubscribe();
      return;
    }
    this.unsubscribe = unsubscribe;
  }

  stop(options: { returnPcm?: boolean } = {}): Float32Array {
    this.startGeneration++;
    this.unsubscribe?.();
    this.unsubscribe = null;
    const pcm =
      options.returnPcm === false
        ? new Float32Array(0)
        : this.buffer.toFloat32Array();
    this.buffer.clear();
    return pcm;
  }

  drainFrames(): LogicalCaptureFrame[] {
    return this.buffer.drainFrames();
  }

  stats(): { frames: number; bytes: number; droppedFrames: number } {
    return this.buffer.stats();
  }
}

export const sharedMicrophoneAudioEdge = new SharedMicrophoneAudioEdge();
