import { contextBridge, ipcRenderer } from "electron";
import { IPC } from "./shared/ipc-channels";

contextBridge.exposeInMainWorld("notchy", {
  // ─── Window ──────────────────────────────────────────────
  getSizeInfo: () => ipcRenderer.invoke(IPC.WINDOW_SIZE_INFO),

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

  // ─── Notch status (legacy, used by mascot state mapping) ──
  onNotchStatus: (fn: (status: string) => void) => {
    const handler = (_e: any, status: string) => fn(status);
    ipcRenderer.on(IPC.NOTCH_STATUS, handler);
    return () => ipcRenderer.removeListener(IPC.NOTCH_STATUS, handler);
  },
  notchClick: () => ipcRenderer.send(IPC.NOTCH_CLICK),
});
