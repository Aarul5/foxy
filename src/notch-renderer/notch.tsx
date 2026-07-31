import React, { useEffect, useState, useRef, useCallback } from "react";
import { createRoot } from "react-dom/client";
// Type-only — the runtime voice modules (onnxruntime-web, ~MBs) are imported
// LAZILY on first voice use so the frequently-recreated notch window doesn't
// pay that cost when voice is unused.
import type {
  Tts,
  VoiceController,
  VoiceDeviceController,
  VoiceDeviceControllerState,
  VoiceState,
} from "./voice";
import type {
  VoiceStateSnapshot,
  VoiceSttEndpointHint,
  VoiceRemoteAudioState,
  VoiceStopSpeakingPayload,
  VoiceTogglePayload,
  VoiceV3DeviceAck,
  VoiceV3DeviceCommand,
  VoiceV3AcousticEvidence,
} from "../shared/voice-orchestration";

declare global {
  interface Window {
    foxy: any;
  }
}

interface MascotAssets {
  image?: string;
  transparentImage?: string;
  video?: string;
  transparentVideoWebm?: string;
  localPath?: string;
  localVideoPath?: string;
}

interface MascotState {
  currentNodeId: string;
  currentNodeName: string;
  inputs: Record<string, boolean | number>;
  activeEdgeId: string | null;
  isPlaying: boolean;
  nodeAssets?: MascotAssets;
  edgeAssets?: MascotAssets;
  currentModel?: string;
}

interface PendingPermission {
  id: string;
  toolName: string;
  inputPreview: string;
  toolInput: Record<string, any>;
  suggestions: any[];
  projectName?: string;
}

interface SizeInfo {
  sizeKey: string;
  baseWidth: number;
  baseHeight: number;
  bubbleWidth: number;
  hasBubble: boolean;
  isExpanded: boolean;
}

interface AgentInteractionOption {
  id: string;
  label: string;
}
interface AgentInteraction {
  id: string;
  kind: "present" | "ask" | "confirm";
  title?: string;
  body?: string;
  speakable: string;
  options?: AgentInteractionOption[];
  source?: string;
  link?: string;
}

const NODE_COLORS: Record<string, string> = {
  idle: "#6c63ff",
  working: "#f59e0b",
  thinking: "#f59e0b",
  "needs-attention": "#ef4444",
  "needs attention": "#ef4444",
  alert: "#ef4444",
  compacting: "#6b7280",
};

const EMOJI_FALLBACK: Record<string, string> = {
  idle: "\u{1F60A}",
  working: "\u{1F4BB}",
  thinking: "\u{1F914}",
  "needs-attention": "\u{1F440}",
  "needs attention": "\u{1F440}",
  alert: "\u{1F440}",
  compacting: "\u{23F3}",
};

// Try to restore the last-known mascot state from localStorage.
// The Foxy window is destroyed + recreated every time the speech bubble
// opens/closes. Without this, the React app remounts with mascotState=null
// and briefly flashes the loading dots during an active Working/Thinking state.
function loadCachedMascotState(): MascotState | null {
  try {
    const raw = localStorage.getItem("foxy-mascot-state");
    if (!raw) return null;
    const cached = JSON.parse(raw);
    // Ignore stale caches (older than 10 min) — the main process will send
    // a fresh one shortly anyway, but this prevents restoring a dead session.
    if (Date.now() - (cached.savedAt || 0) > 10 * 60 * 1000) return null;
    return cached.state as MascotState;
  } catch {
    return null;
  }
}

function MascotApp() {
  const [mascotState, setMascotState] = useState<MascotState | null>(
    loadCachedMascotState,
  );
  const [permissions, setPermissions] = useState<PendingPermission[]>([]);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [autoApprove, setAutoApprove] = useState(false);
  const [autoApproveDelay, setAutoApproveDelay] = useState(20);
  const [sizeInfo, setSizeInfo] = useState<SizeInfo | null>(null);
  // Only show 5s loading on cold start, not on page reloads from window recreation
  const lastLoadingTs = parseInt(
    localStorage.getItem("foxy-loading-ts") || "0",
  );
  const isColdStart = Date.now() - lastLoadingTs > 4 * 60 * 60 * 1000;
  const [loadingDone, setLoadingDone] = useState(!isColdStart);
  // Double-buffered videos for smooth crossfade on edge changes.
  // One buffer holds the currently-visible video, the other is used to
  // preload the next one. When the next video is ready, we swap which
  // buffer is "active" — CSS opacity transition handles the crossfade.
  const videoARef = useRef<HTMLVideoElement>(null);
  const videoBRef = useRef<HTMLVideoElement>(null);
  const [activeBuffer, setActiveBuffer] = useState<"A" | "B">("A");
  const prevEdgeId = useRef<string | null>(null);
  const dragRef = useRef<{ startX: number; startY: number } | null>(null);
  // Tap vs drag vs double-tap detection on the mascot (see pointer handlers).
  const downPosRef = useRef<{ x: number; y: number } | null>(null);
  const movedRef = useRef(false);
  const lastTapRef = useRef(0);
  const tapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const topPermIdRef = useRef<string | undefined>(undefined);
  const agentIntIdRef = useRef<string | undefined>(undefined);
  const [isBubbleExpanded, setIsBubbleExpanded] = useState(false);
  const [usagePercent, setUsagePercent] = useState<number | null>(null);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [showUsage, setShowUsage] = useState(true); // default true until persisted value arrives
  const [showModelInfo, setShowModelInfo] = useState(true); // default true until persisted value arrives
  const [worryMode, setWorryMode] = useState(false);
  // Active agent-interaction alert (meeting prep etc.) shown as a Foxy bubble.
  const [agentInteraction, setAgentInteraction] =
    useState<AgentInteraction | null>(null);
  // Push-to-talk voice indicator state (idle hides the badge).
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [wakeListening, setWakeListening] = useState(false);
  const [remoteAudioState, setRemoteAudioState] =
    useState<VoiceRemoteAudioState>({ active: false });
  const voiceStateRef = useRef<VoiceState>("idle");
  const orchestrationEnabledRef = useRef(false);
  const audioWorkletCaptureRef = useRef(false);
  const neuralVadRef = useRef(false);
  const v3ContinuousMediaRef = useRef(false);
  const v3SemanticTurnRef = useRef(false);
  const v3ProviderEffectsRef = useRef(false);
  const unifiedSpeakerRef = useRef(false);
  const naturalBargeInRef = useRef(false);

  // Show loading video for 5 seconds on cold start only
  useEffect(() => {
    if (!isColdStart) return;
    const timer = setTimeout(() => {
      setLoadingDone(true);
      localStorage.setItem("foxy-loading-ts", String(Date.now()));
    }, 5000);
    return () => clearTimeout(timer);
  }, []);

  // Init
  useEffect(() => {
    console.log(
      "[AUDIT:RENDER] MascotApp mounted. window.foxy exists:",
      !!window.foxy,
    );
    if (!window.foxy) {
      console.log(
        "[AUDIT:RENDER] ERROR: window.foxy is undefined — preload may not have loaded!",
      );
      return;
    }

    // Load size info — also restore isBubbleExpanded from main process,
    // since the window recreate (for resize) tears down React state.
    window.foxy.getSizeInfo().then((info: SizeInfo) => {
      console.log("[AUDIT:RENDER] getSizeInfo returned:", JSON.stringify(info));
      setSizeInfo(info);
      setIsBubbleExpanded(info.isExpanded || false);
    });

    // Load auto-approve setting
    window.foxy.getSettings().then((s: any) => {
      setAutoApprove(s?.autoApproveEnabled ?? false);
      setAutoApproveDelay(s?.autoApproveDelay ?? 20);
      orchestrationEnabledRef.current =
        s?.voiceFeatureFlags?.eventOrchestration === true;
      audioWorkletCaptureRef.current =
        s?.voiceFeatureFlags?.audioWorkletCapture === true;
      neuralVadRef.current = s?.voiceFeatureFlags?.neuralVad === true;
      v3ContinuousMediaRef.current =
        s?.voiceFeatureFlags?.v3ContinuousMedia === true;
      v3SemanticTurnRef.current =
        s?.voiceFeatureFlags?.v3SemanticTurn === true;
      v3ProviderEffectsRef.current =
        s?.voiceFeatureFlags?.v3ProviderEffects === true;
      unifiedSpeakerRef.current =
        s?.voiceFeatureFlags?.unifiedSpeaker === true;
      naturalBargeInRef.current =
        s?.voiceFeatureFlags?.naturalBargeIn === true;
    });
    const unsubSettings = window.foxy.onSettingsChanged((s: any) => {
      setAutoApprove(s?.autoApproveEnabled ?? false);
      setAutoApproveDelay(s?.autoApproveDelay ?? 20);
      orchestrationEnabledRef.current =
        s?.voiceFeatureFlags?.eventOrchestration === true;
      audioWorkletCaptureRef.current =
        s?.voiceFeatureFlags?.audioWorkletCapture === true;
      neuralVadRef.current = s?.voiceFeatureFlags?.neuralVad === true;
      v3ContinuousMediaRef.current =
        s?.voiceFeatureFlags?.v3ContinuousMedia === true;
      v3SemanticTurnRef.current =
        s?.voiceFeatureFlags?.v3SemanticTurn === true;
      v3ProviderEffectsRef.current =
        s?.voiceFeatureFlags?.v3ProviderEffects === true;
      unifiedSpeakerRef.current =
        s?.voiceFeatureFlags?.unifiedSpeaker === true;
      naturalBargeInRef.current =
        s?.voiceFeatureFlags?.naturalBargeIn === true;
    });

    window.foxy.getMascotState().then((s: MascotState) => setMascotState(s));
    window.foxy
      .getPermissions()
      .then((d: any) => setPermissions(d.queue || []));

    const unsubMascot = window.foxy.onMascotState((s: MascotState) =>
      setMascotState(s),
    );
    const unsubPerm = window.foxy.onPermissionChanged(
      (q: PendingPermission[]) => {
        setPermissions(q);
        // Re-fetch size info when permissions change (window may have resized)
        window.foxy.getSizeInfo().then((info: SizeInfo) => setSizeInfo(info));
      },
    );

    // Usage tracking
    window.foxy.getUsageState().then((s: any) => {
      if (s?.currentPercent != null) setUsagePercent(s.currentPercent);
      if (s?.worryMode != null) setWorryMode(s.worryMode);
      if (s?.showUsage != null) setShowUsage(s.showUsage);
      if (s?.showModelInfo != null) setShowModelInfo(s.showModelInfo);
      setActiveModel(s?.activeModel ?? null);
    });
    const unsubUsage = window.foxy.onUsageStateUpdated((s: any) => {
      if (s == null) {
        // Legacy / safety: null means clear everything
        setUsagePercent(null);
        setActiveModel(null);
        setWorryMode(false);
        return;
      }
      if (s?.currentPercent != null) setUsagePercent(s.currentPercent);
      if (s?.worryMode != null) setWorryMode(s.worryMode);
      if (s?.showUsage != null) setShowUsage(s.showUsage);
      if (s?.showModelInfo != null) setShowModelInfo(s.showModelInfo);
      setActiveModel(s?.activeModel ?? null);
    });
    const unsubWorry = window.foxy.onUsageWorryMode((wm: boolean) =>
      setWorryMode(wm),
    );

    // Agent-interaction alerts (meeting prep etc.) → Foxy bubble.
    // Re-hydrate on mount: showing the bubble triggers a window recreate
    // (transparent-window resize), which remounts this renderer and wipes the
    // pushed INTERACTION_SHOW. Pull the active interaction back, exactly as we
    // re-fetch the permission queue above.
    window.foxy.getActiveInteraction().then((req: AgentInteraction | null) => {
      if (req) setAgentInteraction(req);
    });
    const unsubIShow = window.foxy.onInteractionShow((req: AgentInteraction) =>
      setAgentInteraction(req),
    );
    const unsubIDismiss = window.foxy.onInteractionDismiss((id: string) =>
      setAgentInteraction((cur) => (cur && cur.id === id ? null : cur)),
    );

    // ── Voice (push-to-talk): tap the hotkey to record, tap again to send.
    // Transcription happens natively in main; the renderer only records + speaks.
    // Built lazily on first use so the frequent window recreates stay cheap. ──
    let voiceController: VoiceController | null = null;
    let voiceTts: Tts | null = null;
    let duplexGovernor: import("./voice/duplex-governor").DuplexGovernor | null = null;
    let voiceLoading: Promise<VoiceController> | null = null;
    const ensureVoice = (): Promise<VoiceController> => {
      if (!voiceLoading) {
        voiceLoading = import("./voice").then(
          ({
            AdaptiveEndpointDetector,
            AudioWorkletCapture,
            DEFAULT_ADAPTIVE_ENDPOINT,
            DuplexGovernor,
            EndpointDetector,
            LocalVoiceActivityClassifier,
            ManualEndpointDetector,
            Recorder,
            Tts,
            VoiceController,
          }) => {
            const localVad = new LocalVoiceActivityClassifier();
            duplexGovernor = new DuplexGovernor({
              naturalBargeInEnabled: () =>
                naturalBargeInRef.current && audioWorkletCaptureRef.current,
              semanticAuthorityEnabled: () =>
                v3SemanticTurnRef.current &&
                orchestrationEnabledRef.current,
              onModeChange: (mode, reason) => {
                console.log(`[VOICE:duplex] mode=${mode} reason=${reason}`);
                window.foxy.voiceDiagnosticsAudio({
                  duplexMode: mode,
                  duplexReason: reason,
                });
              },
              onDuck: (ducked) => voiceTts?.setDucked(ducked),
              onCandidate: () => {
                window.foxy.voiceDiagnosticsAudio({
                  duplexReason: "semantic-interruption-candidate",
                });
              },
              onAccept: () => {
                // Acoustic acceptance mutes locally first; main invalidates the
                // generation and aborts providers in parallel. Wake capture is
                // shared/local and continues collecting the replacement turn.
                voiceTts?.cancel();
                window.foxy.voiceAbort();
              },
            });
            voiceTts = new Tts({
              unifiedSpeakerEnabled: () => unifiedSpeakerRef.current,
              onUnifiedMetric: (metric) => {
                console.log(`[VOICE:speaker] event=${metric.type}`);
                if (metric.type === "render-reference" && metric.value)
                  duplexGovernor?.observeRenderReference(metric.value as never);
                if (metric.type === "playback-ack" && metric.value)
                  window.foxy.voiceV3PlaybackAck(metric.value);
                if (metric.type === "complete" || metric.type === "flush")
                  duplexGovernor?.reset(metric.type);
                if (
                  metric.type === "flush" &&
                  (metric.value as { underruns?: number } | undefined)?.underruns
                ) {
                  window.foxy.voiceDiagnosticsAudio({ speakerUnderrun: true });
                }
              },
            });
            const recorder = audioWorkletCaptureRef.current
              ? new AudioWorkletCapture({
                  neuralVad: {
                    classify: (samples) => {
                      if (!neuralVadRef.current) {
                        localVad.reset();
                        return undefined;
                      }
                      return localVad.classify(samples);
                    },
                  },
                  onEvent: (event) => {
                    console.log(
                      `[VOICE:capture] event=${event.type}${
                        event.type === "device-profile"
                          ? ` routing=${event.routing} headset=${event.headset}`
                          : ""
                      }`,
                    );
                    if (event.type === "device-profile") {
                      duplexGovernor?.observeDevice({
                        echoCancellation: event.echoCancellation,
                        headset: event.headset,
                      });
                      window.foxy.voiceDiagnosticsAudio({
                        deviceLabel: event.deviceLabel,
                        inputRouting: event.routing,
                        echoCancellation: event.echoCancellation,
                        headset: event.headset,
                      });
                    } else if (event.type === "device-change") {
                      duplexGovernor?.observeDevice({ changed: true });
                    }
                    if (
                      event.type === "permission-revoked" ||
                      event.type === "device-removed" ||
                      event.type === "processor-error"
                    ) {
                      voiceController?.onCaptureUnavailable();
                    }
                  },
                })
              : new Recorder();
            voiceController = new VoiceController({
              recorder,
              createEndpoint: (trigger) =>
                trigger === "manual"
                  ? new ManualEndpointDetector()
                  : audioWorkletCaptureRef.current
                    ? new AdaptiveEndpointDetector({
                        ...DEFAULT_ADAPTIVE_ENDPOINT,
                        mode: "wake",
                      })
                    : new EndpointDetector(),
              tts: {
                speak: (t: string) =>
                  voiceTts!.speak(t, () => voiceController?.onSpeakDone()),
                playChunk: (
                  chunk: import("./voice/chunk-queue").SpeechChunk & {
                    outOfBand?: boolean;
                  },
                  onAllDone?: () => void,
                ) => voiceTts!.playChunk(chunk, onAllDone),
                cancel: () => voiceTts!.cancel(),
              },
              sendAudio: (payload) => window.foxy.voiceAudio(payload),
              sendAudioFrame: audioWorkletCaptureRef.current
                ? (payload) => window.foxy.voiceAudioFrame(payload)
                : undefined,
              endAudioStream: audioWorkletCaptureRef.current
                ? (payload) => window.foxy.voiceAudioStreamEnd(payload)
                : undefined,
              cancelAudioStream: audioWorkletCaptureRef.current
                ? (payload) => window.foxy.voiceAudioStreamCancel(payload)
                : undefined,
              abort: (payload) => window.foxy.voiceAbort(payload),
              reportPlayback: (event) => window.foxy.voicePlaybackEvent(event),
              reportBehavior: (event) => window.foxy.voiceBehaviorEvent(event),
              setState: (s: VoiceState) => {
                // The media edge always needs the renderer's actual acoustic
                // playback state, even when V3 owns the user-facing state
                // projection. Otherwise Foxy's own speech is captured as a
                // fresh continuous user turn.
                voiceStateRef.current = s;
                if (orchestrationEnabledRef.current) return;
                setVoiceState(s);
              },
            });
            return voiceController;
          },
        );
      }
      return voiceLoading;
    };

    // V3 continuous media ownership is independent of the legacy wake and
    // push-to-talk flows. The main process sends a default-off authoritative
    // command; this renderer edge enforces privacy before any audio egress.
    let voiceDeviceController: VoiceDeviceController | null = null;
    let voiceDeviceVad:
      | import("./voice/local-vad").LocalVoiceActivityClassifier
      | null = null;
    let v3ContinuousTurnCapture:
      | import("./voice/continuous-turn-capture").ContinuousTurnCapture
      | null = null;
    let voiceDeviceLoading: Promise<VoiceDeviceController> | null = null;
    let activeVoiceDeviceCommand: VoiceV3DeviceCommand | null = null;
    let latestVoiceDeviceSequence = 0;
    let voiceDeviceDisposed = false;
    let voiceDeviceApply = Promise.resolve();
    const voiceDeviceSequence = (commandId: string) => {
      const match = /^media-(\d+)-/.exec(commandId);
      return match ? Number(match[1]) : 0;
    };
    const acknowledgeVoiceDeviceState = (
      state: VoiceDeviceControllerState,
    ) => {
      const command = activeVoiceDeviceCommand;
      if (!command || voiceDeviceDisposed) return;
      const ack: VoiceV3DeviceAck = {
        schemaVersion: 3,
        commandId: command.commandId,
        sessionId: state.sessionId,
        lifecycle: state.lifecycle,
        transport: state.transport,
        privacyMode: state.privacyMode,
        mediaEpoch: state.mediaEpoch,
        deviceEpoch: state.deviceEpoch,
        highestSourceSample: state.highestSourceSample,
        occurredAtMs: Date.now(),
        ...(state.errorCategory
          ? { errorCategory: state.errorCategory }
          : {}),
      };
      window.foxy.voiceV3DeviceAck(ack);
    };
    const ensureVoiceDevice = (): Promise<VoiceDeviceController> => {
      if (!voiceDeviceLoading) {
        voiceDeviceLoading = import("./voice").then(
          ({
            ContinuousTurnCapture,
            LocalVoiceActivityClassifier,
            VoiceDeviceController,
            sharedMicrophoneAudioEdge,
          }) => {
            voiceDeviceVad = new LocalVoiceActivityClassifier();
            v3ContinuousTurnCapture = new ContinuousTurnCapture({
              send: (payload) => window.foxy.voiceAudio(payload),
            });
            const controller = new VoiceDeviceController({
              edge: sharedMicrophoneAudioEdge,
              onLocalFrame: () => {},
              onEngagedFrame: (owned) => {
                const command = activeVoiceDeviceCommand;
                if (
                  !command ||
                  command.desired !== "open" ||
                  command.privacyMode !== "engaged" ||
                  command.sessionId !== owned.sessionId
                ) {
                  return;
                }
                let speechProbability = 0;
                try {
                  speechProbability =
                    voiceDeviceVad?.classify(owned.frame.data) ?? 0;
                } catch {
                  voiceDeviceVad?.reset();
                }
                const assistantSpeaking =
                  voiceStateRef.current === "speaking";
                const evidence: VoiceV3AcousticEvidence = {
                  schemaVersion: 3,
                  sessionId: owned.sessionId,
                  mediaEpoch: owned.mediaEpoch,
                  deviceEpoch: owned.deviceEpoch,
                  sourceSampleStart: owned.sourceSampleStart,
                  sourceSampleEnd: owned.sourceSampleEnd,
                  durationMs: owned.frame.durationMs,
                  rms: owned.frame.rms,
                  speechProbability,
                  // Render-reference correlation is added in W09. Until then,
                  // overlap is never called low-risk.
                  echoRisk: assistantSpeaking ? "uncertain" : "low",
                  assistantSpeaking,
                  occurredAtMs: Date.now(),
                };
                window.foxy.voiceV3AcousticEvidence(evidence);
                v3ContinuousTurnCapture?.observe(owned, evidence);
              },
              onState: acknowledgeVoiceDeviceState,
              onEvent: (event) => {
                if (
                  event.type === "device-change" ||
                  event.type === "device-removed" ||
                  event.type === "permission-revoked" ||
                  event.type === "processor-error"
                ) {
                  voiceDeviceVad?.reset();
                  v3ContinuousTurnCapture?.reset();
                }
                window.foxy.voiceBehaviorEvent({
                  name: "v3.device_edge_event",
                  occurredAtMs: Date.now(),
                  attributes: { eventType: event.type },
                });
              },
            });
            if (voiceDeviceDisposed) controller.kill("renderer-unmounted");
            voiceDeviceController = controller;
            return controller;
          },
        );
      }
      return voiceDeviceLoading;
    };
    const applyVoiceDeviceCommand = (command: VoiceV3DeviceCommand) => {
      if (
        command?.schemaVersion !== 3 ||
        typeof command.commandId !== "string"
      ) {
        return;
      }
      const sequence = voiceDeviceSequence(command.commandId);
      if (sequence && sequence <= latestVoiceDeviceSequence) return;
      latestVoiceDeviceSequence = sequence || latestVoiceDeviceSequence + 1;
      voiceDeviceApply = voiceDeviceApply
        .then(async () => {
          if (voiceDeviceDisposed) return;
          activeVoiceDeviceCommand = command;
          if (command.desired === "closed") {
            if (voiceDeviceController) {
              acknowledgeVoiceDeviceState(
                voiceDeviceController.kill(command.reason),
              );
            } else {
              window.foxy.voiceV3DeviceAck({
                schemaVersion: 3,
                commandId: command.commandId,
                sessionId: null,
                lifecycle: "closed",
                transport: "stopped",
                privacyMode: "muted",
                mediaEpoch: 0,
                deviceEpoch: 0,
                highestSourceSample: 0,
                occurredAtMs: Date.now(),
              } satisfies VoiceV3DeviceAck);
            }
            return;
          }
          if (!command.sessionId) {
            await window.foxy.voiceV3Kill("open-command-without-session");
            return;
          }
          const controller = await ensureVoiceDevice();
          if (voiceDeviceDisposed) return;
          await controller.openSession(command.sessionId, command.privacyMode);
          acknowledgeVoiceDeviceState(controller.snapshot());
        })
        .catch((error: unknown) => {
          console.log("[VOICE:v3-device] apply failed:", String(error));
          if (!voiceDeviceDisposed) {
            void window.foxy.voiceV3Kill("renderer-device-apply-failed");
          }
        });
    };
    const unsubV3Device = window.foxy.onVoiceV3DeviceCommand(
      applyVoiceDeviceCommand,
    );
    void window.foxy
      .voiceV3DeviceGet()
      .then(applyVoiceDeviceCommand)
      .catch((error: unknown) =>
        console.log("[VOICE:v3-device] rehydrate failed:", String(error)),
      );

    const unsubVToggle = window.foxy.onVoiceToggle((payload: VoiceTogglePayload) => {
      // A hotkey/tap is a fresh user gesture. It may explicitly engage an
      // eligible V3 continuous session; once engaged, later turns need no
      // wake word. Feature-off installs reject this call and keep legacy PTT.
      const v3Default =
        v3ContinuousMediaRef.current &&
        v3SemanticTurnRef.current &&
        v3ProviderEffectsRef.current;
      if (v3Default) {
        void window.foxy.voiceV3SetPrivacy("engaged").catch((error: unknown) =>
          console.log("[VOICE:v3-device] engage failed:", String(error)),
        );
        return;
      }
      void ensureVoice().then((c) => c.toggle(payload.trigger ?? "manual"));
    });
    const unsubVSpeak = window.foxy.onVoiceSpeak(
      (d: { text: string; outOfBand?: boolean }) => {
        void ensureVoice().then((c) => c.onSpeak(d.text, d.outOfBand));
      },
    );
    const unsubVStop = window.foxy.onVoiceStopSpeaking(
      (payload: VoiceStopSpeakingPayload) => {
        void ensureVoice().then((c) => c.onStopSpeaking(payload));
      },
    );
    const unsubVPlay = window.foxy.onVoicePlayAudio(
      (d: {
        bytes: Uint8Array;
        mime: string;
        turnId?: number;
        seq?: number;
        final?: boolean;
        outOfBand?: boolean;
        thenRecord?: boolean;
        traceId?: string;
        sessionId?: string;
        generation?: number;
        turnStartedAtMs?: number;
        chunkCreatedAtMs?: number;
        encoding?: "pcm_s16le" | "pcm_f32le" | "wav" | "opus";
        sampleRate?: number;
        channels?: number;
        durationMs?: number;
        timestampMs?: number;
        segmentId?: string;
        segmentSequence?: number;
        segmentFinal?: boolean;
      }) => {
        void ensureVoice().then((c) =>
          c.onPlayChunk({
            bytes: d.bytes,
            mime: d.mime,
            // Legacy one-shot sends carry no turn fields — treat each as its
            // own completed turn so they still play.
            turnId: d.turnId ?? -1,
            seq: d.seq ?? 0,
            final: d.final ?? true,
            outOfBand: d.outOfBand,
            thenRecord: d.thenRecord,
            traceId: d.traceId,
            sessionId: d.sessionId,
            generation: d.generation,
            turnStartedAtMs: d.turnStartedAtMs,
            chunkCreatedAtMs: d.chunkCreatedAtMs,
            encoding: d.encoding,
            sampleRate: d.sampleRate,
            channels: d.channels,
            durationMs: d.durationMs,
            timestampMs: d.timestampMs,
            segmentId: d.segmentId,
            segmentSequence: d.segmentSequence,
            segmentFinal: d.segmentFinal,
          }),
        );
      },
    );
    const applyAuthoritativeVoiceState = (snapshot: VoiceStateSnapshot | null) => {
      if (!snapshot || !orchestrationEnabledRef.current) return;
      voiceStateRef.current = snapshot.rendererState;
      setVoiceState(snapshot.rendererState);
    };
    const unsubVState = window.foxy.onVoiceState(
      (snapshot: VoiceStateSnapshot) => applyAuthoritativeVoiceState(snapshot),
    );
    const unsubVSttHint = window.foxy.onVoiceSttEndpointHint(
      (hint: VoiceSttEndpointHint) =>
        voiceController?.updateEndpointHints(
          {
            sttStability: hint.stability,
            incompletePhrase: hint.incompletePhrase,
          },
          hint.traceId,
        ),
    );
    const unsubVRemoteAudio = window.foxy.onVoiceRemoteAudioState(
      (state: VoiceRemoteAudioState) => setRemoteAudioState(state),
    );
    void window.foxy
      .voiceStateGet()
      .then((snapshot: VoiceStateSnapshot | null) =>
        applyAuthoritativeVoiceState(snapshot),
      )
      .catch(() => {});

    // Wake word lifecycle. The window is recreated on every resize, so the
    // mount PULLS the state (a main push at load time races this subscription
    // — the bug that silently killed the wake word). The push then covers
    // live settings toggles only.
    let wakeListener: import("./voice/wake-listener").WakeListener | null =
      null;
    const applyWakeState = (listening: boolean) => {
      void (async () => {
        if (listening && !wakeListener) {
          const { WakeListener } = await import("./voice/wake-listener");
          wakeListener = new WakeListener({
            send: (pcm, during, duplexMode, preempted) =>
              window.foxy.voiceWakeAudio(
                pcm,
                during,
                duplexMode,
                preempted,
              ),
            state: () => voiceStateRef.current,
            useAudioWorklet: () => audioWorkletCaptureRef.current,
            onEvent: (event) => {
              console.log(
                `[VOICE:wake] edge-event=${event.type}${
                  event.type === "device-profile"
                    ? ` routing=${event.routing} headset=${event.headset}`
                    : ""
                }`,
              );
              if (event.type === "device-profile") {
                duplexGovernor?.observeDevice({
                  echoCancellation: event.echoCancellation,
                  headset: event.headset,
                });
                window.foxy.voiceDiagnosticsAudio({
                  deviceLabel: event.deviceLabel,
                  inputRouting: event.routing,
                  echoCancellation: event.echoCancellation,
                  headset: event.headset,
                });
              } else if (event.type === "device-change") {
                duplexGovernor?.observeDevice({ changed: true });
              } else if (
                event.type === "device-removed" ||
                event.type === "permission-revoked"
              ) {
                duplexGovernor?.observeDevice({
                  changed: true,
                  echoCancellation: false,
                });
              }
              if (
                event.type === "permission-revoked" ||
                event.type === "device-removed" ||
                event.type === "processor-error"
              ) {
                wakeListener?.stop();
                setWakeListening(false);
              }
            },
            observeDuplexFrame: (frame) => {
              if (voiceStateRef.current === "speaking")
                duplexGovernor?.observeMicFrame(frame);
            },
            duplexMode: () => duplexGovernor?.modeForPlayback() ?? "command",
            consumeAcceptedBarge: () =>
              duplexGovernor?.consumeAcceptedBarge() ?? false,
            continuousIdleCapture: () =>
              v3ContinuousMediaRef.current &&
              v3SemanticTurnRef.current,
          });
        }
        if (listening) {
          await wakeListener!
            .start()
            .catch((e: unknown) =>
              console.log("[VOICE:wake] start failed:", e),
            );
          setWakeListening(wakeListener!.isRunning());
        } else {
          wakeListener?.stop();
          setWakeListening(false);
        }
      })();
    };
    const unsubWake = window.foxy.onVoiceWakeState(applyWakeState);
    void window.foxy
      .voiceWakeGet?.()
      .then((listening: boolean) => applyWakeState(!!listening))
      .catch(() => {});

    return () => {
      unsubMascot();
      unsubPerm();
      unsubSettings();
      unsubUsage();
      unsubWorry();
      unsubIShow();
      unsubIDismiss();
      unsubVToggle();
      unsubVSpeak();
      unsubVStop();
      unsubVPlay();
      unsubVState();
      unsubVSttHint();
      unsubVRemoteAudio();
      unsubV3Device();
      voiceDeviceDisposed = true;
      voiceDeviceController?.kill("renderer-unmounted");
      v3ContinuousTurnCapture?.reset();
      unsubWake();
      wakeListener?.stop();
      voiceTts?.cancel();
    };
  }, []);

  // Play video when edge changes — uses double-buffering for smooth crossfade.
  // Flow:
  //   1. Debounce rapid edge changes (transition → loop within 80ms = only final)
  //   2. Load new src into the INACTIVE video element
  //   3. Wait for its `canplay` event (first frame decoded)
  //   4. Start it playing
  //   5. Swap `activeBuffer` — CSS opacity transitions one out / the other in
  //   6. Pause the now-inactive (old) video after the crossfade settles
  const pendingEdgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingReadyHandler = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!mascotState?.activeEdgeId) return;
    if (mascotState.activeEdgeId === prevEdgeId.current) return;

    const edgeId = mascotState.activeEdgeId;
    const edgeAssets = mascotState.edgeAssets;
    const url =
      edgeAssets?.localVideoPath ||
      edgeAssets?.transparentVideoWebm ||
      edgeAssets?.video;

    console.log(
      "[AUDIT:RENDER] Edge changed:",
      JSON.stringify({
        edgeId,
        prevEdgeId: prevEdgeId.current,
        videoUrl: url || "(none)",
        activeBuffer,
      }),
    );

    // Cancel any pending swap that hasn't fired yet
    if (pendingEdgeTimer.current) {
      clearTimeout(pendingEdgeTimer.current);
    }
    // Detach any outstanding canplay listener from a superseded swap
    if (pendingReadyHandler.current) {
      const oldInactive = activeBuffer === "A" ? videoBRef : videoARef;
      oldInactive.current?.removeEventListener(
        "canplay",
        pendingReadyHandler.current,
      );
      pendingReadyHandler.current = null;
    }

    // Skip debounce on fresh mount (prevEdgeId was null) — avoids static-image
    // flash after window recreation. Debounce only matters for rapid edge churn.
    const debounceMs = prevEdgeId.current === null ? 0 : 80;
    pendingEdgeTimer.current = setTimeout(() => {
      pendingEdgeTimer.current = null;

      if (!url) {
        // No video for this edge — fade out both buffers, fall back to static image
        console.log("[AUDIT:RENDER] No video URL — stopping video buffers");
        videoARef.current?.pause();
        videoBRef.current?.pause();
        setVideoPlaying(false);
        return;
      }

      // Choose the hidden buffer to preload the new video into
      const inactiveRef = activeBuffer === "A" ? videoBRef : videoARef;
      const activeRef = activeBuffer === "A" ? videoARef : videoBRef;
      if (!inactiveRef.current) return;

      const inactiveEl = inactiveRef.current;
      inactiveEl.loop = true;
      inactiveEl.muted = true;

      // If the inactive buffer is already loaded with this URL (edge returned to
      // an earlier state), just play it and swap — no reload needed.
      const sameUrl = inactiveEl.src === url || inactiveEl.currentSrc === url;

      const swapWhenReady = () => {
        pendingReadyHandler.current = null;
        inactiveEl
          .play()
          .then(() => {
            console.log(
              "[AUDIT:RENDER] Next-buffer playing — swapping visibility",
            );
            setActiveBuffer((prev) => (prev === "A" ? "B" : "A"));
            setVideoPlaying(true);
            // Pause the now-inactive (old) buffer AFTER the 200ms crossfade
            setTimeout(() => {
              if (activeRef.current && activeRef.current !== inactiveEl) {
                try {
                  activeRef.current.pause();
                } catch {
                  /* ignore */
                }
              }
            }, 220);
          })
          .catch((err) => {
            console.log(
              "[AUDIT:RENDER] Next-buffer play() rejected:",
              err?.message || err,
            );
          });
      };

      if (sameUrl && inactiveEl.readyState >= 2) {
        // First frame already available — swap immediately (no flicker)
        swapWhenReady();
      } else {
        // Need to (re)load — wait for first frame before swapping
        pendingReadyHandler.current = swapWhenReady;
        inactiveEl.addEventListener("canplay", swapWhenReady, { once: true });
        inactiveEl.src = url;
        inactiveEl.load();
      }
    }, debounceMs);

    setImgError(false);
    prevEdgeId.current = mascotState.activeEdgeId;
  }, [mascotState?.activeEdgeId, activeBuffer]);

  // Drag handlers — pointer capture guarantees pointerup fires even when the
  // mouse is released outside the Electron window, preventing the listener
  // accumulation bug that made movement speed grow on each drag.
  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest(".speech-bubble")) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.screenX, startY: e.screenY };
    downPosRef.current = { x: e.screenX, y: e.screenY };
    movedRef.current = false;
  }, []);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (!dragRef.current) return;
    const dx = e.screenX - dragRef.current.startX;
    const dy = e.screenY - dragRef.current.startY;
    dragRef.current = { startX: e.screenX, startY: e.screenY };
    window.foxy.mascotDragMove(dx, dy);
    // Mark as a drag once the pointer moves beyond a small threshold from
    // where it went down, so a release isn't mistaken for a tap.
    if (downPosRef.current) {
      const totX = e.screenX - downPosRef.current.x;
      const totY = e.screenY - downPosRef.current.y;
      if (Math.hypot(totX, totY) > 4) movedRef.current = true;
    }
  }, []);

  const handlePointerUp = useCallback(() => {
    dragRef.current = null;
    downPosRef.current = null;
    if (movedRef.current) return; // was a drag, not a tap

    const now = Date.now();
    if (now - lastTapRef.current < 350) {
      // Double-tap → open the settings/usage window. Cancel the pending
      // single-tap animation so it doesn't also fire.
      lastTapRef.current = 0;
      if (tapTimerRef.current) {
        clearTimeout(tapTimerRef.current);
        tapTimerRef.current = null;
      }
      window.foxy?.openUsagePanel();
    } else {
      // Single tap → trigger the mascot animation, but defer briefly so a
      // following tap can upgrade it to a double-tap.
      lastTapRef.current = now;
      if (tapTimerRef.current) clearTimeout(tapTimerRef.current);
      tapTimerRef.current = setTimeout(() => {
        window.foxy?.mascotClicked();
        tapTimerRef.current = null;
      }, 280);
    }
  }, []);

  const handleToggleExpand = useCallback((contentLength?: number) => {
    // Coerce: container onClick handlers pass a MouseEvent here — only a real
    // number is a content-length hint (used to size the agent bubble, which
    // main can't measure since it doesn't hold the interaction body).
    const hint = typeof contentLength === "number" ? contentLength : undefined;
    setIsBubbleExpanded((prev) => {
      const next = !prev;
      // The window is recreated by main (transparent windows on Windows
      // can't be resized in place). The new renderer will read isExpanded
      // back from getSizeInfo on mount, so this optimistic update is just
      // for the brief moment before the swap.
      window.foxy?.setBubbleExpanded(next, hint);
      return next;
    });
  }, []);

  // AUDIT: log ALL renderer state changes to console (piped to audit log via main process)
  useEffect(() => {
    if (mascotState) {
      console.log(
        "[AUDIT:RENDER] mascotState updated:",
        JSON.stringify({
          nodeName: mascotState.currentNodeName,
          nodeId: mascotState.currentNodeId,
          edgeId: mascotState.activeEdgeId,
          isPlaying: mascotState.isPlaying,
          videoPlaying,
          imgError,
          hasNodeAssets: !!(
            mascotState.nodeAssets?.localPath ||
            mascotState.nodeAssets?.transparentImage ||
            mascotState.nodeAssets?.image
          ),
          nodeAssetLocalPath: mascotState.nodeAssets?.localPath || "(none)",
          nodeAssetTransparent:
            mascotState.nodeAssets?.transparentImage || "(none)",
          nodeAssetImage: mascotState.nodeAssets?.image || "(none)",
          hasEdgeAssets: !!(
            mascotState.edgeAssets?.transparentVideoWebm ||
            mascotState.edgeAssets?.video ||
            (mascotState.edgeAssets as any)?.localVideoPath
          ),
          edgeVideoWebm:
            mascotState.edgeAssets?.transparentVideoWebm || "(none)",
          edgeVideo: mascotState.edgeAssets?.video || "(none)",
          edgeLocalVideo:
            (mascotState.edgeAssets as any)?.localVideoPath || "(none)",
          inputs: {
            isWorking: mascotState.inputs["agent::isWorking"],
            isIdle: mascotState.inputs["agent::isIdle"],
            isAlert: mascotState.inputs["agent::isAlert"],
          },
        }),
      );
    } else {
      console.log("[AUDIT:RENDER] mascotState is NULL — waiting for data");
    }
  }, [mascotState, videoPlaying, imgError]);

  // Collapse the expanded bubble when the top permission changes (new alert).
  // Skip the first-mount transition: on initial mount the ref is undefined,
  // and we should NOT treat that as a change (would needlessly recreate the
  // window right after the renderer already mounted in its expanded state).
  useEffect(() => {
    const newTopId = permissions[0]?.id;
    const oldId = topPermIdRef.current;
    if (newTopId !== oldId) {
      topPermIdRef.current = newTopId;
      if (oldId !== undefined && isBubbleExpanded) {
        setIsBubbleExpanded(false);
        window.foxy?.setBubbleExpanded(false);
      }
    }
  }, [permissions, isBubbleExpanded]);

  // Collapse the expanded bubble when the agent interaction changes (e.g. the
  // before-prep confirm gives way to the after-prep "ready" alert), so each new
  // alert starts at its compact size. Same first-mount guard as permissions.
  useEffect(() => {
    const newId = agentInteraction?.id;
    const oldId = agentIntIdRef.current;
    if (newId !== oldId) {
      agentIntIdRef.current = newId;
      if (oldId !== undefined && isBubbleExpanded) {
        setIsBubbleExpanded(false);
        window.foxy?.setBubbleExpanded(false);
      }
    }
  }, [agentInteraction, isBubbleExpanded]);

  // AUDIT: log permission changes
  useEffect(() => {
    console.log(
      "[AUDIT:RENDER] permissions changed:",
      JSON.stringify({
        count: permissions.length,
        tools: permissions.map((p) => p.toolName),
      }),
    );
  }, [permissions]);

  // AUDIT: log sizeInfo changes
  useEffect(() => {
    console.log("[AUDIT:RENDER] sizeInfo changed:", JSON.stringify(sizeInfo));
  }, [sizeInfo]);

  // Persist mascotState so that a window recreate (caused by the speech
  // bubble expanding/collapsing) can restore the previous state instantly
  // instead of flashing the loading dots.
  useEffect(() => {
    if (!mascotState) return;
    try {
      localStorage.setItem(
        "foxy-mascot-state",
        JSON.stringify({ state: mascotState, savedAt: Date.now() }),
      );
    } catch {
      /* quota or serialization failure — non-fatal */
    }
  }, [mascotState]);

  if (!mascotState || !loadingDone) {
    return (
      <div className="mascot-app">
        <div className="mascot-character has-assets">
          <div className="mascot-loading">
            <div className="mascot-loading-dot" />
            <div className="mascot-loading-dot" />
            <div className="mascot-loading-dot" />
          </div>
        </div>
      </div>
    );
  }

  const nodeLookup = (
    mascotState.currentNodeName || mascotState.currentNodeId
  ).toLowerCase();
  const color = NODE_COLORS[nodeLookup] || "#6c63ff";
  const isWorking =
    mascotState.inputs["agent::isWorking"] === true ||
    mascotState.inputs["claudeCode::isWorking"] === true;
  const isAlert =
    mascotState.inputs["agent::isAlert"] === true ||
    mascotState.inputs["claudeCode::isAlert"] === true;
  const hasAssets = !!(
    mascotState.nodeAssets?.localPath ||
    mascotState.nodeAssets?.transparentImage ||
    mascotState.nodeAssets?.image
  );
  const imageUrl =
    mascotState.nodeAssets?.localPath ||
    mascotState.nodeAssets?.transparentImage ||
    mascotState.nodeAssets?.image;
  const topPerm = permissions[0] || null;
  const sessionCount =
    (mascotState.inputs["agent::sessionCount"] as number) ||
    (mascotState.inputs["claudeCode::sessionCount"] as number) ||
    0;

  // Responsive bubble width from window size info
  const bubbleWidth = sizeInfo?.bubbleWidth || 200;
  // Cap character width to 85% of the BASE window width so it doesn't grow
  // when the window expands to accommodate the speech bubble.
  const characterMaxWidth = sizeInfo
    ? `${Math.round(sizeInfo.baseWidth * 0.85)}px`
    : undefined;

  return (
    <div
      className={`mascot-app${worryMode && showUsage ? " worry-mode" : ""}`}
      data-size={sizeInfo?.sizeKey}
    >
      {/* Speech bubble — above mascot */}
      {topPerm && (
        <SpeechBubble
          permission={topPerm}
          queueSize={permissions.length}
          autoApprove={autoApprove}
          autoApproveDelay={autoApproveDelay}
          bubbleWidth={bubbleWidth}
          isExpanded={isBubbleExpanded}
          onToggleExpand={handleToggleExpand}
          onAllow={(id) => window.foxy.permissionAction(id, "approve")}
          onDeny={(id) => window.foxy.permissionAction(id, "deny")}
          onDismiss={(id) => window.foxy.permissionAction(id, "defer")}
        />
      )}

      {/* Agent-interaction bubble (meeting prep etc.) — permissions take priority */}
      {!topPerm && agentInteraction && (
        <AgentAlertBubble
          interaction={agentInteraction}
          bubbleWidth={bubbleWidth}
          isExpanded={isBubbleExpanded}
          onToggleExpand={() =>
            handleToggleExpand(
              (agentInteraction.body || agentInteraction.speakable || "")
                .length,
            )
          }
          onChoose={(choiceId) => {
            window.foxy.interactionResolve(agentInteraction.id, choiceId);
            setAgentInteraction(null);
          }}
          onOpen={(link) => window.foxy.openFile(link)}
        />
      )}

      {/* State badge */}
      <div className="mascot-state-badge" style={{ background: color }}>
        {mascotState.currentNodeName}
        {sessionCount > 1 && (
          <span
            className="session-count"
            title={`${sessionCount} active sessions`}
          >
            {sessionCount}
          </span>
        )}
      </div>

      {/* Voice indicator — only while a push-to-talk turn is active */}
      {voiceState !== "idle" && (
        <div className="voice-indicator">
          {voiceState === "recording" ? "listening" : voiceState}
        </div>
      )}

      {remoteAudioState.active && (
        <div
          className="remote-audio-indicator"
          title={
            remoteAudioState.kind === "tts"
              ? "Speakable assistant text is being synthesized by your selected cloud provider"
              : "Microphone audio is being transcribed by your selected cloud provider"
          }
          aria-label={
            remoteAudioState.kind === "tts"
              ? "Cloud speech synthesis active"
              : "Cloud transcription active"
          }
        >
          {remoteAudioState.kind === "tts" ? "cloud voice" : "cloud mic"}
        </div>
      )}

      {/* Wake-word armed badge — idle only, hidden while a turn is live */}
      {wakeListening && voiceState === "idle" && (
        <div
          title="Wake word armed — say 'Hey Foxy'"
          style={{
            position: "absolute",
            top: 2,
            right: 2,
            fontSize: 9,
            opacity: 0.8,
          }}
        >
          {"\u{1F399}"}
        </div>
      )}

      {/* Mascot character */}
      <div
        className={`mascot-character ${hasAssets && !imgError ? "has-assets" : ""}`}
        style={{
          // Clamp to base width so the character doesn't grow when the window
          // expands sideways to fit the speech bubble.
          ...(characterMaxWidth ? { maxWidth: characterMaxWidth } : {}),
          ...(!hasAssets || imgError
            ? {
                background: `radial-gradient(circle at 30% 30%, ${color}40, ${color}15)`,
                border: `2px solid ${color}50`,
                animation: isWorking
                  ? "pulse 1.5s ease-in-out infinite"
                  : isAlert
                    ? "shake 0.5s ease-in-out infinite"
                    : "none",
              }
            : {}),
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        title="Double-click to open settings"
      >
        {/* Double-buffered videos — the inactive one preloads the next video
            so the active one never has to change src mid-display. CSS opacity
            transition produces the smooth crossfade. */}
        <video
          ref={videoARef}
          className="mascot-video"
          onError={(e) => {
            console.log(
              "[AUDIT:RENDER] videoA onError:",
              (e.target as HTMLVideoElement).error?.message,
            );
          }}
          style={{
            opacity: videoPlaying && activeBuffer === "A" ? 1 : 0,
          }}
          muted
          playsInline
          loop
        />
        <video
          ref={videoBRef}
          className="mascot-video"
          onError={(e) => {
            console.log(
              "[AUDIT:RENDER] videoB onError:",
              (e.target as HTMLVideoElement).error?.message,
            );
          }}
          style={{
            opacity: videoPlaying && activeBuffer === "B" ? 1 : 0,
          }}
          muted
          playsInline
          loop
        />

        {/* Static image — only shown when video is NOT playing */}
        {hasAssets && imageUrl && !imgError && !videoPlaying && (
          <img
            className="mascot-image"
            src={imageUrl}
            alt={mascotState.currentNodeName}
            draggable={false}
            onLoad={() => {
              console.log("[AUDIT:RENDER] image onLoad SUCCESS:", imageUrl);
            }}
            onError={() => {
              console.log("[AUDIT:RENDER] image onError FAILED:", imageUrl);
              setImgError(true);
            }}
          />
        )}

        {/* Emoji fallback — only when no assets at all */}
        {(!hasAssets || imgError) && (
          <span className="mascot-emoji">
            {EMOJI_FALLBACK[nodeLookup] || "\u{1F60A}"}
          </span>
        )}

        {isAlert && (!hasAssets || imgError) && (
          <div className="mascot-alert-ring" />
        )}
      </div>

      {/* Model label + LED usage meter.
          Model label: shown when showModelInfo is enabled and a session is active.
          LED meter + percentage: only shown when showUsage is enabled. */}
      {((showModelInfo && activeModel != null) ||
        (showUsage && usagePercent != null)) &&
        (() => {
          const modelDisplay =
            showModelInfo && activeModel ? formatModelName(activeModel) : null;
          const ledVisible = showUsage && usagePercent != null;
          const titleStr =
            modelDisplay && ledVisible
              ? `${modelDisplay} · ${usagePercent!.toFixed(1)}% of 5-hr block`
              : modelDisplay
                ? modelDisplay
                : ledVisible
                  ? `${usagePercent!.toFixed(1)}% of 5-hr block`
                  : "";
          return (
            <div
              className="mascot-model-label"
              title={titleStr}
              onClick={
                ledVisible ? () => window.foxy.openUsagePanel() : undefined
              }
              style={ledVisible ? { cursor: "pointer" } : undefined}
            >
              {ledVisible && <LedMeter percent={usagePercent!} />}
              <span>
                {modelDisplay}
                {ledVisible && (
                  <span className="led-meter-pct">
                    {modelDisplay && <>&nbsp;·&nbsp;</>}
                    {usagePercent!.toFixed(0)}%
                  </span>
                )}
              </span>
            </div>
          );
        })()}
    </div>
  );
}

// ─── Model name formatter ─────────────────────────────────────────────────────

/** Convert raw JSONL model strings to human-readable names.
 *  e.g. "claude-sonnet-4-6-20250514" → "Claude Sonnet 4.6"
 *       "claude-opus-4-7"            → "Claude Opus 4.7"
 */
function formatModelName(raw: string): string {
  const lower = raw.toLowerCase();
  // Quick aliases (CLI shorthand like "sonnet", "opus", "haiku")
  const ALIASES: Record<string, string> = {
    opus: "Claude Opus 4.7",
    "opus[1m]": "Claude Opus 4.7",
    sonnet: "Claude Sonnet 4.6",
    haiku: "Claude Haiku 4.5",
  };
  if (ALIASES[lower]) return ALIASES[lower];
  // Full model string: claude-<family>-<major>[-<minor>[-<date>]]
  const m = lower.match(/claude[- ](opus|sonnet|haiku)[- ](\d+)[- ]?(\d*)/);
  if (m) {
    const [, family, major, minor] = m;
    const ver = minor ? `${major}.${minor}` : major;
    return `Claude ${family.charAt(0).toUpperCase() + family.slice(1)} ${ver}`;
  }
  return raw; // unknown model — show as-is
}

// ─── LED Meter component ─────────────────────────────────────────────────────

function LedMeter({ percent }: { percent: number }) {
  const SEGMENTS = 10;
  const filled = Math.min(SEGMENTS, Math.round((percent / 100) * SEGMENTS));

  const segmentColor = (i: number): string => {
    // i is 0-indexed from left
    const position = (i + 1) / SEGMENTS; // 0.1 → 1.0
    if (position <= 0.5) return "var(--led-green, #22c55e)";
    if (position <= 0.7) return "var(--led-yellow, #facc15)";
    if (position <= 0.85) return "var(--led-orange, #f97316)";
    return "var(--led-red, #ef4444)";
  };

  return (
    <div className="led-meter">
      {Array.from({ length: SEGMENTS }, (_, i) => (
        <span
          key={i}
          className="led-segment"
          style={i < filled ? { background: segmentColor(i) } : undefined}
        />
      ))}
    </div>
  );
}

function SpeechBubble({
  permission,
  queueSize,
  autoApprove,
  autoApproveDelay,
  bubbleWidth,
  isExpanded,
  onToggleExpand,
  onAllow,
  onDeny,
  onDismiss,
}: {
  permission: PendingPermission;
  queueSize: number;
  autoApprove: boolean;
  autoApproveDelay: number;
  bubbleWidth: number;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onAllow: (id: string) => void;
  onDeny: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const [countdown, setCountdown] = useState(autoApproveDelay);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!autoApprove) return;
    setCountdown(autoApproveDelay);

    timerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          if (timerRef.current) clearInterval(timerRef.current);
          onAllow(permission.id);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [autoApprove, autoApproveDelay, permission.id]);

  const handleAllow = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (timerRef.current) clearInterval(timerRef.current);
    onAllow(permission.id);
  };

  const handleDeny = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (timerRef.current) clearInterval(timerRef.current);
    onDeny(permission.id);
  };

  return (
    <div
      className={`speech-bubble${isExpanded ? " expanded" : ""}`}
      style={isExpanded ? undefined : { width: bubbleWidth }}
      onClick={onToggleExpand}
    >
      {/* Project name — shows which terminal session */}
      {permission.projectName && (
        <div className="bubble-project">{permission.projectName}</div>
      )}

      {/* Top row: tool badge + expand toggle + close */}
      <div className="bubble-top">
        <span className="bubble-tool-badge">{permission.toolName}</span>
        <div className="bubble-top-actions">
          <button
            className="bubble-icon-btn"
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand();
            }}
            title={isExpanded ? "Collapse" : "Expand details"}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              {isExpanded ? (
                <polyline points="18 15 12 9 6 15" />
              ) : (
                <polyline points="6 9 12 15 18 9" />
              )}
            </svg>
          </button>
          <button
            className="bubble-icon-btn"
            onClick={(e) => {
              e.stopPropagation();
              if (timerRef.current) clearInterval(timerRef.current);
              onDismiss(permission.id);
            }}
            title="Dismiss"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      {/* Collapsed: command preview */}
      {!isExpanded &&
        permission.inputPreview &&
        permission.inputPreview !== "{}" && (
          <div className="bubble-preview" title={permission.inputPreview}>
            {permission.inputPreview}
          </div>
        )}

      {/* Expanded: full tool input details */}
      {isExpanded && (
        <div className="bubble-details" onClick={(e) => e.stopPropagation()}>
          {Object.entries(permission.toolInput).length > 0 ? (
            Object.entries(permission.toolInput).map(([key, value]) => {
              const strValue =
                typeof value === "string"
                  ? value
                  : JSON.stringify(value, null, 2);
              return (
                <div key={key} className="bubble-detail-row">
                  <span className="bubble-detail-key">{key}</span>
                  <pre className="bubble-detail-value">{strValue}</pre>
                </div>
              );
            })
          ) : (
            <span className="bubble-detail-empty">No input parameters</span>
          )}
        </div>
      )}

      {/* Action buttons */}
      <div className="bubble-actions">
        <button className="btn-allow" onClick={handleAllow}>
          {autoApprove ? (
            <>
              Allow
              <span className="btn-countdown">({countdown}s)</span>
            </>
          ) : (
            "Allow"
          )}
        </button>
        <button className="btn-deny" onClick={handleDeny}>
          Deny
        </button>
      </div>

      {/* Always allow */}
      <button
        className="btn-always"
        onClick={(e) => {
          e.stopPropagation();
          onAllow(permission.id);
        }}
      >
        Always allow in this project
      </button>

      {queueSize > 1 && <div className="bubble-queue">{queueSize} pending</div>}
    </div>
  );
}

// ─── Agent alert bubble (meeting prep etc.) ────────────────────────────────────
// Reuses the .speech-bubble surface + mascot alert animation (and the same
// expand-to-centre behaviour as permissions), but renders a generic
// {title, body, options} request with dynamic buttons. For a 'present' (no
// options) it shows a Close button (+ Open if a file link is attached).
// Collapsed, the message is clamped to a few readable lines; expanded, it grows
// into a centred, scrollable panel — click the bubble or the chevron to toggle.
function AgentAlertBubble({
  interaction,
  bubbleWidth,
  isExpanded,
  onToggleExpand,
  onChoose,
  onOpen,
}: {
  interaction: AgentInteraction;
  bubbleWidth: number;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onChoose: (choiceId: string) => void;
  onOpen: (link: string) => void;
}) {
  const opts =
    interaction.options && interaction.options.length
      ? interaction.options
      : [{ id: "close", label: "Close" }];
  const message = interaction.body || interaction.speakable || "";
  return (
    <div
      className={`speech-bubble${isExpanded ? " expanded" : ""}`}
      style={isExpanded ? undefined : { width: bubbleWidth }}
      onClick={onToggleExpand}
    >
      <div className="bubble-top">
        <span className="bubble-tool-badge">{interaction.title || "Foxy"}</span>
        <div className="bubble-top-actions">
          <button
            className="bubble-icon-btn"
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand();
            }}
            title={isExpanded ? "Collapse" : "Expand"}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              {isExpanded ? (
                <polyline points="18 15 12 9 6 15" />
              ) : (
                <polyline points="6 9 12 15 18 9" />
              )}
            </svg>
          </button>
        </div>
      </div>

      {/* Readable message — sans-serif, wraps; clamped when collapsed, scrollable when expanded */}
      <div
        className="bubble-message"
        onClick={isExpanded ? (e) => e.stopPropagation() : undefined}
      >
        {message}
      </div>

      <div className="bubble-actions">
        {opts.map((o, i) => (
          <button
            key={o.id}
            className={i === 0 ? "btn-allow" : "btn-deny"}
            onClick={(e) => {
              e.stopPropagation();
              onChoose(o.id);
            }}
          >
            {o.label}
          </button>
        ))}
      </div>
      {interaction.link && (
        <button
          className="btn-always"
          onClick={(e) => {
            e.stopPropagation();
            onOpen(interaction.link!);
          }}
        >
          Open full prep ↗
        </button>
      )}
    </div>
  );
}

// Mount
const rootEl = document.getElementById("notch-root");
if (rootEl) {
  createRoot(rootEl).render(<MascotApp />);
}
