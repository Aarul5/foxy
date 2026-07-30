export const IPC = {
  // Overlay window
  NOTCH_STATUS: "notch:status",
  NOTCH_CLICK: "notch:click",

  // Settings
  SETTINGS_GET: "settings:get",
  SETTINGS_SET: "settings:set",
  SETTINGS_CHANGED: "settings:changed",

  // Hooks
  HOOK_EVENT: "hook:event",
  HOOK_INSTALL: "hook:install",
  HOOK_UNINSTALL: "hook:uninstall",
  HOOK_INSTALL_STATUS: "hook:install-status",

  // Permissions
  PERMISSION_LIST: "permission:list",
  PERMISSION_ACTION: "permission:action",
  PERMISSION_SELECT: "permission:select",
  PERMISSION_CHANGED: "permission:changed",

  // Notifications
  NOTIFICATION_LIST: "notification:list",
  NOTIFICATION_MARK_READ: "notification:mark-read",
  NOTIFICATION_CLEAR_ALL: "notification:clear-all",
  NOTIFICATION_CHANGED: "notification:changed",
  NOTIFICATION_UNREAD_COUNT: "notification:unread-count",
  AGENT_OPEN_FILE: "agent:open-file", // renderer → main (open a prep .md artifact)

  // ─── Agent interactions (notch speech-bubble alerts: ask/confirm/present) ──
  INTERACTION_SHOW: "interaction:show", // main → renderer (show an alert bubble)
  INTERACTION_DISMISS: "interaction:dismiss", // main → renderer (remove it)
  INTERACTION_RESOLVE: "interaction:resolve", // renderer → main (user chose an option)
  INTERACTION_GET_ACTIVE: "interaction:get-active", // renderer → main (re-hydrate after window recreate)
  AGENT_TEST_PREP_ALERT: "agent:test-prep-alert", // renderer → main (mockup before/after flow)

  // ─── Voice (push-to-talk assistant) ───────────────────────────────────────
  VOICE_SET_ENABLED: "voice:set-enabled", // renderer → main (toggle the feature)
  VOICE_TOGGLE: "voice:toggle", // main → renderer (hotkey → start/stop a capture turn)
  VOICE_STATE: "voice:state", // main → renderer (idle/recording/thinking/speaking)
  VOICE_STATE_GET: "voice:state-get", // renderer → main (authoritative rehydrate)
  VOICE_PLAYBACK_EVENT: "voice:playback-event", // renderer → main (start/end/flush ack)
  VOICE_AUDIO: "voice:audio", // renderer → main (captured 16kHz mono float32 PCM)
  VOICE_AUDIO_FRAME: "voice:audio-frame",
  VOICE_AUDIO_STREAM_END: "voice:audio-stream-end",
  VOICE_AUDIO_STREAM_CANCEL: "voice:audio-stream-cancel",
  VOICE_STT_ENDPOINT_HINT: "voice:stt-endpoint-hint",
  VOICE_REMOTE_AUDIO_STATE: "voice:remote-audio-state",
  VOICE_UTTERANCE: "voice:utterance", // renderer → main (text drive, optional)
  VOICE_ABORT: "voice:abort", // renderer → main (barge-in: abort in-flight turn)
  VOICE_SPEAK: "voice:speak", // main → renderer (text for local TTS)
  VOICE_PLAY_AUDIO: "voice:play-audio", // main → renderer (synthesized audio bytes + mime)
  VOICE_STOP_SPEAKING: "voice:stop-speaking", // main → renderer (turn over / barge-in)
  VOICE_TEXT_QUERY: "voice:text-query", // renderer → main (type a command → reply text, optionally spoken)
  VOICE_WAKE_AUDIO: "voice:wake-audio", // renderer → main (2s PCM window for wake matching)
  VOICE_WAKE_STATE: "voice:wake-state", // main → renderer (wake listening on/off → mic badge)
  VOICE_WAKE_GET: "voice:wake-get", // renderer → main (pull on mount — the push races window recreates)
  VOICE_V3_DEVICE_COMMAND: "voice:v3-device-command", // main → renderer (authoritative media/privacy target)
  VOICE_V3_DEVICE_GET: "voice:v3-device-get", // renderer → main (rehydrate after window recreation)
  VOICE_V3_DEVICE_ACK: "voice:v3-device-ack", // renderer → main (content-free actual device state)
  VOICE_V3_ACOUSTIC_EVIDENCE: "voice:v3-acoustic-evidence", // renderer → main (content-free VAD features)
  VOICE_V3_PLAYBACK_ACK: "voice:v3-playback-ack", // renderer → main (content-free output sample progress)
  VOICE_V3_PRIVACY_SET: "voice:v3-privacy-set", // renderer → main (explicit privacy control)
  VOICE_V3_KILL: "voice:v3-kill", // renderer → main (fail-closed session kill)
  AUTOSTART_GET: "autostart:get", // renderer → main (OS login-item truth)
  AUTOSTART_SET: "autostart:set", // renderer → main (toggle start-at-login)
  AGENT_TEST_GREETING: "agent:test-greeting", // renderer → main (debug: fire greeting)
  VOICE_RULES_OPEN: "voice:rules-open", // renderer → main (open FOXY-RULES.md in editor)
  VOICE_PROVIDER_STATUS: "voice-provider:status",
  VOICE_PROVIDER_SETTINGS_UPDATE: "voice-provider:settings-update",
  VOICE_PROVIDER_SETTINGS_RESET: "voice-provider:settings-reset",
  VOICE_CLOUD_TTS_ENABLED_UPDATE: "voice-provider:cloud-tts-enabled-update",
  VOICE_PROFILE_LIST: "voice-profile:list",
  VOICE_PROFILE_CREATE: "voice-profile:create",
  VOICE_PROFILE_UPDATE: "voice-profile:update",
  VOICE_PROFILE_ROTATE: "voice-profile:rotate",
  VOICE_PROFILE_DELETE: "voice-profile:delete",
  VOICE_PROFILE_TEST: "voice-profile:test",
  VOICE_DIAGNOSTICS_MODE: "voice-diagnostics:mode",
  VOICE_DIAGNOSTICS_AUDIO: "voice-diagnostics:audio",
  VOICE_BEHAVIOR_EVENT: "voice:behavior-event",
  LLM_PROVIDER_STATUS: "llm-provider:status",
  LLM_PROVIDER_SETTINGS_UPDATE: "llm-provider:settings-update",

  // Window size info
  WINDOW_SIZE_INFO: "window:size-info",
  WINDOW_SET_BUBBLE_EXPANDED: "window:set-bubble-expanded",

  // Mascot
  MASCOT_STATE: "mascot:state",
  MASCOT_CONFIG_SET: "mascot:config-set",
  MASCOT_CONFIG_LIST: "mascot:config-list",
  MASCOT_IMPORT_JSON: "mascot:import-json",
  MASCOT_IMPORT_FILE: "mascot:import-file",
  MASCOT_REMOVE: "mascot:remove",
  MASCOT_INPUT: "mascot:input",
  MASCOT_CLICKED: "mascot:clicked",
  MASCOT_HOVER: "mascot:hover",
  MASCOT_DRAG_MOVE: "mascot:drag-move",

  // ─── Usage tracking (ccusage integration) ─────────────────────────────────
  USAGE_STATE_UPDATED: "usage:state-updated", // main → renderer (push)
  USAGE_GET_STATE: "usage:get-state", // renderer → main (pull)
  USAGE_REFRESH: "usage:refresh", // renderer → main (manual refresh)
  USAGE_OPEN_PANEL: "usage:open-panel", // renderer → main
  USAGE_SET_POLLING: "usage:set-polling", // renderer → main
  USAGE_SET_BASELINE: "usage:set-baseline", // renderer → main
  USAGE_SET_QUIET_HOURS: "usage:set-quiet-hours",
  USAGE_SNOOZE: "usage:snooze",
  USAGE_CLEAR_SNOOZE: "usage:clear-snooze",
  USAGE_SET_SHOW: "usage:set-show", // renderer → main (toggle show/hide)
  USAGE_SET_SHOW_MODEL: "usage:set-show-model", // renderer → main (toggle model label)
  USAGE_GET_SETTINGS: "usage:get-settings", // renderer → main (pull mutable settings)
  USAGE_THRESHOLD_EVENT: "usage:threshold-event", // main → renderer
  USAGE_WORRY_MODE: "usage:worry-mode", // main → renderer

  // ─── Agent connectors (headless personal-agent integrations) ──────────────
  CONNECTOR_LIST: "connector:list", // renderer → main (status of all connectors)
  CONNECTOR_SIGN_IN: "connector:sign-in", // renderer → main (interactive OAuth)
  CONNECTOR_DISCONNECT: "connector:disconnect", // renderer → main (revoke local token)
  CONNECTOR_SET_CONFIG: "connector:set-config", // renderer → main (Entra client id/tenant)
  CONNECTOR_SYNC_CALENDAR: "connector:sync-calendar", // renderer → main (manual calendar pull)
  CONNECTOR_SET_AUTO_SYNC: "connector:set-auto-sync", // renderer → main (auto-sync enable + interval)
} as const;
