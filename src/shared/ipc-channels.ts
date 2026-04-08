export const IPC = {
  // Terminal
  TERMINAL_DATA: "terminal:data",
  TERMINAL_INPUT: "terminal:input",
  TERMINAL_RESIZE: "terminal:resize",
  TERMINAL_CREATE: "terminal:create",
  TERMINAL_DESTROY: "terminal:destroy",

  // Sessions
  SESSION_LIST: "session:list",
  SESSION_ADD: "session:add",
  SESSION_REMOVE: "session:remove",
  SESSION_SET_ACTIVE: "session:set-active",
  SESSION_UPDATE: "session:update",
  SESSION_STATE_CHANGED: "session:state-changed",

  // Panel
  PANEL_TOGGLE: "panel:toggle",
  PANEL_SHOW: "panel:show",
  PANEL_HIDE: "panel:hide",
  PANEL_PIN_TOGGLE: "panel:pin-toggle",
  PANEL_EXPAND_TOGGLE: "panel:expand-toggle",

  // Notch
  NOTCH_STATUS: "notch:status",
  NOTCH_HOVER: "notch:hover",
  NOTCH_HOVER_END: "notch:hover-end",
  NOTCH_CLICK: "notch:click",

  // Settings
  SETTINGS_GET: "settings:get",
  SETTINGS_SET: "settings:set",
  SETTINGS_CHANGED: "settings:changed",

  // Checkpoints
  CHECKPOINT_CREATE: "checkpoint:create",
  CHECKPOINT_LIST: "checkpoint:list",
  CHECKPOINT_RESTORE: "checkpoint:restore",
  CHECKPOINT_STATUS: "checkpoint:status",

  // VS Code
  VSCODE_PROJECTS: "vscode:projects",

  // Hooks
  HOOK_EVENT: "hook:event",
  HOOK_INSTALL: "hook:install",
  HOOK_UNINSTALL: "hook:uninstall",
  HOOK_INSTALL_STATUS: "hook:install-status",

  // Permissions
  PERMISSION_LIST: "permission:list",
  PERMISSION_ACTION: "permission:action",
  PERMISSION_SELECT: "permission:select",
  PERMISSION_EXPAND: "permission:expand",
  PERMISSION_CHANGED: "permission:changed",
  PERMISSION_SUGGEST: "permission:suggest",

  // Notifications
  NOTIFICATION_LIST: "notification:list",
  NOTIFICATION_MARK_READ: "notification:mark-read",
  NOTIFICATION_CLEAR_ALL: "notification:clear-all",
  NOTIFICATION_CHANGED: "notification:changed",
  NOTIFICATION_UNREAD_COUNT: "notification:unread-count",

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

  // Session Switcher
  SESSION_SWITCHER_OPEN: "session-switcher:open",
  SESSION_SWITCHER_CLOSE: "session-switcher:close",
  SESSION_SWITCHER_SELECT: "session-switcher:select",

  // Overlay
  OVERLAY_RESIZE: "overlay:resize",
  OVERLAY_SNOOZE: "overlay:snooze",
  OVERLAY_CONTEXT_MENU: "overlay:context-menu",
} as const;
