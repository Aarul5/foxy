import { contextBridge, ipcRenderer } from "electron";
import { IPC } from "./shared/ipc-channels";

contextBridge.exposeInMainWorld("notchy", {
  // Sessions
  getSessions: () => ipcRenderer.invoke(IPC.SESSION_LIST),
  addSession: (opts?: {
    projectName?: string;
    projectPath?: string;
    workingDirectory?: string;
  }) => ipcRenderer.invoke(IPC.SESSION_ADD, opts),
  removeSession: (id: string) => ipcRenderer.send(IPC.SESSION_REMOVE, id),
  setActiveSession: (id: string) =>
    ipcRenderer.send(IPC.SESSION_SET_ACTIVE, id),
  onSessionStateChanged: (fn: (state: any) => void) => {
    const handler = (_e: any, state: any) => fn(state);
    ipcRenderer.on(IPC.SESSION_STATE_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC.SESSION_STATE_CHANGED, handler);
  },

  // Terminal
  createTerminal: (sessionId: string) =>
    ipcRenderer.send(IPC.TERMINAL_CREATE, sessionId),
  writeTerminal: (sessionId: string, data: string) =>
    ipcRenderer.send(IPC.TERMINAL_INPUT, sessionId, data),
  resizeTerminal: (sessionId: string, cols: number, rows: number) =>
    ipcRenderer.send(IPC.TERMINAL_RESIZE, sessionId, cols, rows),
  destroyTerminal: (sessionId: string) =>
    ipcRenderer.send(IPC.TERMINAL_DESTROY, sessionId),
  onTerminalData: (fn: (sessionId: string, data: string) => void) => {
    const handler = (_e: any, sessionId: string, data: string) =>
      fn(sessionId, data);
    ipcRenderer.on(IPC.TERMINAL_DATA, handler);
    return () => ipcRenderer.removeListener(IPC.TERMINAL_DATA, handler);
  },

  // Panel
  togglePanel: () => ipcRenderer.send(IPC.PANEL_TOGGLE),
  showPanel: () => ipcRenderer.send(IPC.PANEL_SHOW),
  hidePanel: () => ipcRenderer.send(IPC.PANEL_HIDE),
  togglePin: () => ipcRenderer.send(IPC.PANEL_PIN_TOGGLE),
  toggleExpand: () => ipcRenderer.send(IPC.PANEL_EXPAND_TOGGLE),

  // Settings
  getSettings: () => ipcRenderer.invoke(IPC.SETTINGS_GET),
  setSetting: (key: string, value: unknown) =>
    ipcRenderer.send(IPC.SETTINGS_SET, key, value),
  onSettingsChanged: (fn: (settings: any) => void) => {
    const handler = (_e: any, settings: any) => fn(settings);
    ipcRenderer.on(IPC.SETTINGS_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC.SETTINGS_CHANGED, handler);
  },

  // Checkpoints
  createCheckpoint: (projectPath: string, projectName: string) =>
    ipcRenderer.invoke(IPC.CHECKPOINT_CREATE, projectPath, projectName),
  listCheckpoints: (projectPath: string, projectName: string) =>
    ipcRenderer.invoke(IPC.CHECKPOINT_LIST, projectPath, projectName),
  restoreCheckpoint: (commitHash: string, projectPath: string) =>
    ipcRenderer.invoke(IPC.CHECKPOINT_RESTORE, commitHash, projectPath),
  onCheckpointStatus: (fn: (status: string) => void) => {
    const handler = (_e: any, status: string) => fn(status);
    ipcRenderer.on(IPC.CHECKPOINT_STATUS, handler);
    return () => ipcRenderer.removeListener(IPC.CHECKPOINT_STATUS, handler);
  },

  // Notch (for notch renderer)
  onNotchStatus: (fn: (status: string) => void) => {
    const handler = (_e: any, status: string) => fn(status);
    ipcRenderer.on(IPC.NOTCH_STATUS, handler);
    return () => ipcRenderer.removeListener(IPC.NOTCH_STATUS, handler);
  },
  onNotchHover: (fn: () => void) => {
    const handler = () => fn();
    ipcRenderer.on(IPC.NOTCH_HOVER, handler);
    return () => ipcRenderer.removeListener(IPC.NOTCH_HOVER, handler);
  },
  onNotchHoverEnd: (fn: () => void) => {
    const handler = () => fn();
    ipcRenderer.on(IPC.NOTCH_HOVER_END, handler);
    return () => ipcRenderer.removeListener(IPC.NOTCH_HOVER_END, handler);
  },
  notchClick: () => ipcRenderer.send(IPC.NOTCH_CLICK),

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

  // ─── Session Switcher ─────────────────────────────────────
  onSessionSwitcherOpen: (fn: (data: any) => void) => {
    const handler = (_e: any, data: any) => fn(data);
    ipcRenderer.on(IPC.SESSION_SWITCHER_OPEN, handler);
    return () => ipcRenderer.removeListener(IPC.SESSION_SWITCHER_OPEN, handler);
  },
  onSessionSwitcherClose: (fn: () => void) => {
    const handler = () => fn();
    ipcRenderer.on(IPC.SESSION_SWITCHER_CLOSE, handler);
    return () =>
      ipcRenderer.removeListener(IPC.SESSION_SWITCHER_CLOSE, handler);
  },
  sessionSwitcherSelect: (sessionId: string) =>
    ipcRenderer.send(IPC.SESSION_SWITCHER_SELECT, sessionId),
  sessionSwitcherClose: () => ipcRenderer.send(IPC.SESSION_SWITCHER_CLOSE),
});
