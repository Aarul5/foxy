import { contextBridge, ipcRenderer } from "electron";
import { IPC } from "./shared/ipc-channels";
import type {
  VoiceCapturePayload,
  VoiceCaptureFramePayload,
  VoiceStopSpeakingPayload,
  VoiceCaptureStreamCancelPayload,
  VoiceCaptureStreamEndPayload,
  VoicePlaybackEventPayload,
  VoiceStateSnapshot,
  VoiceSttEndpointHint,
  VoiceRemoteAudioState,
  VoiceBehaviorEventPayload,
  VoiceAbortPayload,
  VoiceTogglePayload,
  VoiceV3DeviceAck,
  VoiceV3DeviceCommand,
  VoiceV3PrivacyMode,
  VoiceV3AcousticEvidence,
  VoiceV3PlaybackAcknowledgement,
} from "./shared/voice-orchestration";

contextBridge.exposeInMainWorld("foxy", {
  // ─── Window ──────────────────────────────────────────────
  getSizeInfo: () => ipcRenderer.invoke(IPC.WINDOW_SIZE_INFO),
  setBubbleExpanded: (expanded: boolean, contentLength?: number) =>
    ipcRenderer.send(IPC.WINDOW_SET_BUBBLE_EXPANDED, expanded, contentLength),

  // ─── Settings ─────────────────────────────────────────────
  getSettings: () => ipcRenderer.invoke(IPC.SETTINGS_GET),
  setSetting: (key: string, value: unknown) =>
    ipcRenderer.send(IPC.SETTINGS_SET, key, value),
  onSettingsChanged: (fn: (settings: any) => void) => {
    const handler = (_e: any, settings: any) => fn(settings);
    ipcRenderer.on(IPC.SETTINGS_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC.SETTINGS_CHANGED, handler);
  },

  // ─── Hooks ────────────────────────────────────────────────
  installHooks: () => ipcRenderer.invoke(IPC.HOOK_INSTALL),
  uninstallHooks: () => ipcRenderer.invoke(IPC.HOOK_UNINSTALL),
  getHookStatus: () => ipcRenderer.invoke(IPC.HOOK_INSTALL_STATUS),
  onHookEvent: (fn: (event: any) => void) => {
    const handler = (_e: any, event: any) => fn(event);
    ipcRenderer.on(IPC.HOOK_EVENT, handler);
    return () => ipcRenderer.removeListener(IPC.HOOK_EVENT, handler);
  },

  // ─── Permissions ──────────────────────────────────────────
  getPermissions: () => ipcRenderer.invoke(IPC.PERMISSION_LIST),
  permissionAction: (id: string, action: string, output?: any) =>
    ipcRenderer.invoke(IPC.PERMISSION_ACTION, id, action, output),
  selectPermission: (index: number) =>
    ipcRenderer.send(IPC.PERMISSION_SELECT, index),
  onPermissionChanged: (fn: (queue: any[]) => void) => {
    const handler = (_e: any, queue: any[]) => fn(queue);
    ipcRenderer.on(IPC.PERMISSION_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC.PERMISSION_CHANGED, handler);
  },

  // ─── Notifications ────────────────────────────────────────
  getNotifications: () => ipcRenderer.invoke(IPC.NOTIFICATION_LIST),
  getUnreadCount: () => ipcRenderer.invoke(IPC.NOTIFICATION_UNREAD_COUNT),
  markNotificationRead: (id: string) =>
    ipcRenderer.send(IPC.NOTIFICATION_MARK_READ, id),
  clearAllNotifications: () => ipcRenderer.send(IPC.NOTIFICATION_CLEAR_ALL),
  openFile: (filePath: string) =>
    ipcRenderer.invoke(IPC.AGENT_OPEN_FILE, filePath),
  onNotificationChanged: (
    fn: (data: { items: any[]; unreadCount: number }) => void,
  ) => {
    const handler = (_e: any, data: any) => fn(data);
    ipcRenderer.on(IPC.NOTIFICATION_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC.NOTIFICATION_CHANGED, handler);
  },

  // ─── Mascot ───────────────────────────────────────────────
  getMascotState: () => ipcRenderer.invoke(IPC.MASCOT_STATE),
  listMascots: () => ipcRenderer.invoke(IPC.MASCOT_CONFIG_LIST),
  setActiveMascot: (name: string) =>
    ipcRenderer.send(IPC.MASCOT_CONFIG_SET, name),
  setMascotInput: (name: string, value: boolean | number) =>
    ipcRenderer.send(IPC.MASCOT_INPUT, name, value),
  mascotClicked: () => ipcRenderer.send(IPC.MASCOT_CLICKED),
  mascotHover: (isOver: boolean) => ipcRenderer.send(IPC.MASCOT_HOVER, isOver),
  onMascotState: (fn: (state: any) => void) => {
    const handler = (_e: any, state: any) => fn(state);
    ipcRenderer.on(IPC.MASCOT_STATE, handler);
    return () => ipcRenderer.removeListener(IPC.MASCOT_STATE, handler);
  },
  importMascotJson: (jsonString: string) =>
    ipcRenderer.invoke(IPC.MASCOT_IMPORT_JSON, jsonString),
  importMascotFile: (filePath: string) =>
    ipcRenderer.invoke(IPC.MASCOT_IMPORT_FILE, filePath),
  removeMascot: (name: string) => ipcRenderer.invoke(IPC.MASCOT_REMOVE, name),

  // ─── Drag ─────────────────────────────────────────────────
  mascotDragMove: (deltaX: number, deltaY: number) =>
    ipcRenderer.send(IPC.MASCOT_DRAG_MOVE, deltaX, deltaY),

  // ─── Overlay status (legacy, used by mascot state mapping) ──
  onNotchStatus: (fn: (status: string) => void) => {
    const handler = (_e: any, status: string) => fn(status);
    ipcRenderer.on(IPC.NOTCH_STATUS, handler);
    return () => ipcRenderer.removeListener(IPC.NOTCH_STATUS, handler);
  },
  notchClick: () => ipcRenderer.send(IPC.NOTCH_CLICK),

  // ─── Usage tracking ────────────────────────────────────────────────────────
  getUsageState: () => ipcRenderer.invoke(IPC.USAGE_GET_STATE),
  getUsageSettings: () => ipcRenderer.invoke(IPC.USAGE_GET_SETTINGS),
  refreshUsage: () => ipcRenderer.invoke(IPC.USAGE_REFRESH),
  openUsagePanel: () => ipcRenderer.send(IPC.USAGE_OPEN_PANEL),
  setUsagePolling: (enabled: boolean, active?: number, idle?: number) =>
    ipcRenderer.send(IPC.USAGE_SET_POLLING, enabled, active, idle),
  setUsageBaseline: (mode: "auto" | number) =>
    ipcRenderer.send(IPC.USAGE_SET_BASELINE, mode),
  setUsageQuietHours: (enabled: boolean, from?: string, to?: string) =>
    ipcRenderer.send(IPC.USAGE_SET_QUIET_HOURS, enabled, from, to),
  snoozeUsage: () => ipcRenderer.send(IPC.USAGE_SNOOZE),
  clearUsageSnooze: () => ipcRenderer.send(IPC.USAGE_CLEAR_SNOOZE),
  setUsageShow: (enabled: boolean) =>
    ipcRenderer.send(IPC.USAGE_SET_SHOW, enabled),
  setUsageShowModel: (enabled: boolean) =>
    ipcRenderer.send(IPC.USAGE_SET_SHOW_MODEL, enabled),
  onUsageStateUpdated: (fn: (state: any) => void) => {
    const handler = (_e: any, state: any) => fn(state);
    ipcRenderer.on(IPC.USAGE_STATE_UPDATED, handler);
    return () => ipcRenderer.removeListener(IPC.USAGE_STATE_UPDATED, handler);
  },
  onUsageThresholdEvent: (fn: (event: any) => void) => {
    const handler = (_e: any, event: any) => fn(event);
    ipcRenderer.on(IPC.USAGE_THRESHOLD_EVENT, handler);
    return () => ipcRenderer.removeListener(IPC.USAGE_THRESHOLD_EVENT, handler);
  },
  onUsageWorryMode: (fn: (worryMode: boolean) => void) => {
    const handler = (_e: any, worryMode: boolean) => fn(worryMode);
    ipcRenderer.on(IPC.USAGE_WORRY_MODE, handler);
    return () => ipcRenderer.removeListener(IPC.USAGE_WORRY_MODE, handler);
  },

  // ─── Agent connectors ──────────────────────────────────────────────────────
  connectorList: () => ipcRenderer.invoke(IPC.CONNECTOR_LIST),
  connectorSignIn: (id: string) =>
    ipcRenderer.invoke(IPC.CONNECTOR_SIGN_IN, id),
  connectorDisconnect: (id: string, account: string) =>
    ipcRenderer.invoke(IPC.CONNECTOR_DISCONNECT, id, account),
  connectorSetConfig: (clientId: string, tenant: string) =>
    ipcRenderer.invoke(IPC.CONNECTOR_SET_CONFIG, clientId, tenant),
  connectorSyncCalendar: (account: string) =>
    ipcRenderer.invoke(IPC.CONNECTOR_SYNC_CALENDAR, account),
  connectorSetAutoSync: (enabled: boolean, intervalMin: number) =>
    ipcRenderer.invoke(IPC.CONNECTOR_SET_AUTO_SYNC, enabled, intervalMin),

  // ─── Agent interaction alerts (Foxy bubble) ─────────────────────────────────
  onInteractionShow: (fn: (req: any) => void) => {
    const handler = (_e: any, req: any) => fn(req);
    ipcRenderer.on(IPC.INTERACTION_SHOW, handler);
    return () => ipcRenderer.removeListener(IPC.INTERACTION_SHOW, handler);
  },
  onInteractionDismiss: (fn: (id: string) => void) => {
    const handler = (_e: any, id: string) => fn(id);
    ipcRenderer.on(IPC.INTERACTION_DISMISS, handler);
    return () => ipcRenderer.removeListener(IPC.INTERACTION_DISMISS, handler);
  },
  interactionResolve: (id: string, choiceId: string) =>
    ipcRenderer.invoke(IPC.INTERACTION_RESOLVE, id, choiceId),
  getActiveInteraction: () => ipcRenderer.invoke(IPC.INTERACTION_GET_ACTIVE),
  testPrepAlert: () => ipcRenderer.invoke(IPC.AGENT_TEST_PREP_ALERT),

  // ─── Voice ─────────────────────────────────────────────────────────────────
  voiceUtterance: (text: string) => ipcRenderer.send(IPC.VOICE_UTTERANCE, text),
  // Send PCM plus privacy-safe timing/trace metadata. Main still accepts the
  // legacy raw ArrayBuffer during the rollout.
  voiceAudio: (payload: VoiceCapturePayload) =>
    ipcRenderer.send(IPC.VOICE_AUDIO, {
      ...payload,
      pcm: payload.pcm.buffer,
    }),
  voiceAudioFrame: (payload: VoiceCaptureFramePayload) =>
    ipcRenderer.send(IPC.VOICE_AUDIO_FRAME, payload),
  voiceAudioStreamEnd: (payload: VoiceCaptureStreamEndPayload) =>
    ipcRenderer.send(IPC.VOICE_AUDIO_STREAM_END, payload),
  voiceAudioStreamCancel: (payload: VoiceCaptureStreamCancelPayload) =>
    ipcRenderer.send(IPC.VOICE_AUDIO_STREAM_CANCEL, payload),
  onVoiceSttEndpointHint: (fn: (hint: VoiceSttEndpointHint) => void) => {
    const handler = (_e: unknown, hint: VoiceSttEndpointHint) => fn(hint);
    ipcRenderer.on(IPC.VOICE_STT_ENDPOINT_HINT, handler);
    return () =>
      ipcRenderer.removeListener(IPC.VOICE_STT_ENDPOINT_HINT, handler);
  },
  onVoiceRemoteAudioState: (fn: (state: VoiceRemoteAudioState) => void) => {
    const handler = (_e: unknown, state: VoiceRemoteAudioState) => fn(state);
    ipcRenderer.on(IPC.VOICE_REMOTE_AUDIO_STATE, handler);
    return () =>
      ipcRenderer.removeListener(IPC.VOICE_REMOTE_AUDIO_STATE, handler);
  },
  voiceAbort: (payload: VoiceAbortPayload = {}) =>
    ipcRenderer.send(IPC.VOICE_ABORT, payload),
  voicePlaybackEvent: (event: VoicePlaybackEventPayload) =>
    ipcRenderer.send(IPC.VOICE_PLAYBACK_EVENT, event),
  voiceStateGet: () => ipcRenderer.invoke(IPC.VOICE_STATE_GET),
  onVoiceState: (fn: (snapshot: VoiceStateSnapshot) => void) => {
    const handler = (_e: unknown, snapshot: VoiceStateSnapshot) => fn(snapshot);
    ipcRenderer.on(IPC.VOICE_STATE, handler);
    return () => ipcRenderer.removeListener(IPC.VOICE_STATE, handler);
  },
  voiceSetEnabled: (enabled: boolean) =>
    ipcRenderer.send(IPC.VOICE_SET_ENABLED, enabled),
  onVoiceSpeak: (fn: (data: { text: string; outOfBand?: boolean }) => void) => {
    const handler = (_e: any, data: { text: string; outOfBand?: boolean }) =>
      fn(data);
    ipcRenderer.on(IPC.VOICE_SPEAK, handler);
    return () => ipcRenderer.removeListener(IPC.VOICE_SPEAK, handler);
  },
  onVoiceStopSpeaking: (fn: (payload: VoiceStopSpeakingPayload) => void) => {
    const handler = (_event: unknown, payload?: VoiceStopSpeakingPayload) =>
      fn(payload ?? {});
    ipcRenderer.on(IPC.VOICE_STOP_SPEAKING, handler);
    return () => ipcRenderer.removeListener(IPC.VOICE_STOP_SPEAKING, handler);
  },
  onVoiceToggle: (fn: (payload: VoiceTogglePayload) => void) => {
    const handler = (_event: unknown, payload?: VoiceTogglePayload) =>
      fn(payload ?? {});
    ipcRenderer.on(IPC.VOICE_TOGGLE, handler);
    return () => ipcRenderer.removeListener(IPC.VOICE_TOGGLE, handler);
  },
  onVoicePlayAudio: (
    fn: (data: {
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
    }) => void,
  ) => {
    const handler = (_e: any, data: any) => fn(data);
    ipcRenderer.on(IPC.VOICE_PLAY_AUDIO, handler);
    return () => ipcRenderer.removeListener(IPC.VOICE_PLAY_AUDIO, handler);
  },
  // Text-drive (voice replica): type a command → reply text, optionally spoken.
  voiceTextQuery: (text: string, speak: boolean) =>
    ipcRenderer.invoke(IPC.VOICE_TEXT_QUERY, text, speak),
  // Wake word ("hey foxy") + presence
  voiceWakeAudio: (
    pcm: Float32Array,
    during: "idle" | "speaking",
    duplexMode: "full" | "command" | "half" = "command",
    preempted = false,
  ) =>
    ipcRenderer.send(
      IPC.VOICE_WAKE_AUDIO,
      pcm.buffer,
      during,
      duplexMode,
      preempted,
    ),
  onVoiceWakeState: (fn: (listening: boolean) => void) => {
    const handler = (_e: any, listening: boolean) => fn(listening);
    ipcRenderer.on(IPC.VOICE_WAKE_STATE, handler);
    return () => ipcRenderer.removeListener(IPC.VOICE_WAKE_STATE, handler);
  },
  voiceWakeGet: () => ipcRenderer.invoke(IPC.VOICE_WAKE_GET),
  voiceV3DeviceGet: (): Promise<VoiceV3DeviceCommand> =>
    ipcRenderer.invoke(IPC.VOICE_V3_DEVICE_GET),
  onVoiceV3DeviceCommand: (
    fn: (command: VoiceV3DeviceCommand) => void,
  ) => {
    const handler = (_e: unknown, command: VoiceV3DeviceCommand) =>
      fn(command);
    ipcRenderer.on(IPC.VOICE_V3_DEVICE_COMMAND, handler);
    return () =>
      ipcRenderer.removeListener(IPC.VOICE_V3_DEVICE_COMMAND, handler);
  },
  voiceV3DeviceAck: (ack: VoiceV3DeviceAck) =>
    ipcRenderer.send(IPC.VOICE_V3_DEVICE_ACK, ack),
  voiceV3AcousticEvidence: (evidence: VoiceV3AcousticEvidence) =>
    ipcRenderer.send(IPC.VOICE_V3_ACOUSTIC_EVIDENCE, evidence),
  voiceV3PlaybackAck: (acknowledgement: VoiceV3PlaybackAcknowledgement) =>
    ipcRenderer.send(IPC.VOICE_V3_PLAYBACK_ACK, acknowledgement),
  voiceV3SetPrivacy: (
    privacyMode: VoiceV3PrivacyMode,
  ): Promise<VoiceV3DeviceCommand> =>
    ipcRenderer.invoke(IPC.VOICE_V3_PRIVACY_SET, privacyMode),
  voiceV3Kill: (reason?: string): Promise<VoiceV3DeviceCommand> =>
    ipcRenderer.invoke(IPC.VOICE_V3_KILL, reason),
  autostartGet: () => ipcRenderer.invoke(IPC.AUTOSTART_GET),
  autostartSet: (enabled: boolean) =>
    ipcRenderer.invoke(IPC.AUTOSTART_SET, enabled),
  testGreeting: () => ipcRenderer.invoke(IPC.AGENT_TEST_GREETING),
  voiceRulesOpen: () => ipcRenderer.invoke(IPC.VOICE_RULES_OPEN),
  // Provider setup is deliberately separate from generic settings. These
  // privileged calls return redacted metadata only; no credential read API is
  // exposed to the renderer.
  voiceProviderStatus: () => ipcRenderer.invoke(IPC.VOICE_PROVIDER_STATUS),
  llmProviderStatus: () => ipcRenderer.invoke(IPC.LLM_PROVIDER_STATUS),
  llmProviderUpdateSettings: (settings: unknown) =>
    ipcRenderer.invoke(IPC.LLM_PROVIDER_SETTINGS_UPDATE, settings),
  voiceProviderUpdateSettings: (settings: unknown) =>
    ipcRenderer.invoke(IPC.VOICE_PROVIDER_SETTINGS_UPDATE, settings),
  voiceProviderResetSettings: () =>
    ipcRenderer.invoke(IPC.VOICE_PROVIDER_SETTINGS_RESET),
  voiceCloudTtsSetEnabled: (enabled: boolean) =>
    ipcRenderer.invoke(IPC.VOICE_CLOUD_TTS_ENABLED_UPDATE, enabled),
  voiceProfileList: () => ipcRenderer.invoke(IPC.VOICE_PROFILE_LIST),
  voiceProfileCreate: (profile: unknown) =>
    ipcRenderer.invoke(IPC.VOICE_PROFILE_CREATE, profile),
  voiceProfileUpdate: (profileId: string, update: unknown) =>
    ipcRenderer.invoke(IPC.VOICE_PROFILE_UPDATE, profileId, update),
  voiceProfileRotate: (profileId: string, credential: string) =>
    ipcRenderer.invoke(IPC.VOICE_PROFILE_ROTATE, profileId, credential),
  voiceProfileDelete: (profileId: string) =>
    ipcRenderer.invoke(IPC.VOICE_PROFILE_DELETE, profileId),
  voiceProfileTest: (profileId: string) =>
    ipcRenderer.invoke(IPC.VOICE_PROFILE_TEST, profileId),
  voiceDiagnosticsMode: (enabled: boolean) =>
    ipcRenderer.invoke(IPC.VOICE_DIAGNOSTICS_MODE, enabled),
  voiceDiagnosticsAudio: (value: unknown) =>
    ipcRenderer.send(IPC.VOICE_DIAGNOSTICS_AUDIO, value),
  voiceBehaviorEvent: (event: VoiceBehaviorEventPayload) =>
    ipcRenderer.send(IPC.VOICE_BEHAVIOR_EVENT, event),
});
