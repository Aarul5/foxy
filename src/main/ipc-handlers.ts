import { ipcMain } from "electron";
import { IPC } from "../shared/ipc-channels";
import { sessionStore } from "./session-store";
import { settingsManager } from "./settings-manager";
import { PermissionAction } from "../shared/types";
import { hookInstaller } from "./hook-installer";
import { permissionManager } from "./permission-manager";
import { notificationStore } from "./notification-store";
import { mascotEngine } from "./mascot-engine";
import { mascotStore } from "./mascot-store";
import { sessionSwitcher } from "./session-switcher";

export function registerIpcHandlers(): void {
  // --- Settings ---
  ipcMain.handle(IPC.SETTINGS_GET, () => settingsManager.getAll());

  ipcMain.on(IPC.SETTINGS_SET, (_e, key: string, value: unknown) => {
    settingsManager.set(key as any, value as any);
  });

  // --- Hooks ---
  ipcMain.handle(IPC.HOOK_INSTALL, () => {
    const port = settingsManager.get("httpPort");
    const success = hookInstaller.install(port);
    settingsManager.set("hookInstalled", success);
    return { success };
  });

  ipcMain.handle(IPC.HOOK_UNINSTALL, () => {
    const success = hookInstaller.uninstall();
    settingsManager.set("hookInstalled", false);
    return { success };
  });

  ipcMain.handle(IPC.HOOK_INSTALL_STATUS, () => hookInstaller.getStatus());

  // --- Permissions ---
  ipcMain.handle(IPC.PERMISSION_LIST, () => ({
    queue: permissionManager.getQueue(),
    selectedIndex: permissionManager.getSelectedIndex(),
  }));

  ipcMain.handle(
    IPC.PERMISSION_ACTION,
    (_e, id: string, action: string, output?: any) => {
      switch (action) {
        case PermissionAction.Approve:
          return permissionManager.approve(id, output);
        case PermissionAction.Deny:
          return permissionManager.deny(id);
        case PermissionAction.Defer:
          return permissionManager.defer(id);
        default:
          return false;
      }
    },
  );

  ipcMain.on(IPC.PERMISSION_SELECT, (_e, index: number) => {
    permissionManager.selectByIndex(index);
  });

  // --- Notifications ---
  ipcMain.handle(IPC.NOTIFICATION_LIST, () => notificationStore.getAll());
  ipcMain.handle(IPC.NOTIFICATION_UNREAD_COUNT, () =>
    notificationStore.getUnreadCount(),
  );

  ipcMain.on(IPC.NOTIFICATION_MARK_READ, (_e, id: string) => {
    notificationStore.markRead(id);
  });

  ipcMain.on(IPC.NOTIFICATION_CLEAR_ALL, () => {
    notificationStore.clearAll();
  });

  // --- Mascot ---
  ipcMain.handle(IPC.MASCOT_STATE, () => mascotEngine.getState());
  ipcMain.handle(IPC.MASCOT_CONFIG_LIST, () => mascotStore.listMascots());

  ipcMain.on(IPC.MASCOT_CONFIG_SET, (_e, name: string) => {
    if (mascotStore.setActiveMascot(name)) {
      mascotEngine.loadConfig(mascotStore.getActiveMascot());
    }
  });

  ipcMain.on(IPC.MASCOT_INPUT, (_e, name: string, value: boolean | number) => {
    mascotEngine.setInput(name, value);
  });

  ipcMain.on(IPC.MASCOT_CLICKED, () => {
    mascotEngine.setClicked();
  });

  ipcMain.on(IPC.MASCOT_HOVER, (_e, isOver: boolean) => {
    mascotEngine.setMouseOver(isOver);
  });

  ipcMain.handle(IPC.MASCOT_IMPORT_JSON, async (_e, jsonString: string) => {
    try {
      const config = await mascotStore.importFromJson(jsonString);
      mascotEngine.loadConfig(config);
      return { success: true, name: config.name };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle(IPC.MASCOT_IMPORT_FILE, async (_e, filePath: string) => {
    try {
      const config = await mascotStore.importFromFile(filePath);
      mascotEngine.loadConfig(config);
      return { success: true, name: config.name };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle(IPC.MASCOT_REMOVE, (_e, name: string) => {
    const removed = mascotStore.removeMascot(name);
    if (removed) mascotEngine.loadConfig(mascotStore.getActiveMascot());
    return { success: removed };
  });

  // --- Session Switcher ---
  ipcMain.on(IPC.SESSION_SWITCHER_SELECT, (_e, sessionId: string) => {
    sessionStore.setActive(sessionId);
    sessionSwitcher.close();
  });

  ipcMain.on(IPC.SESSION_SWITCHER_CLOSE, () => {
    sessionSwitcher.close();
  });

  // --- Settings changes broadcast ---
  settingsManager.onChange((settings) => {
    const { notchWindow } = require("./notch-window");
    notchWindow.safeSend(IPC.SETTINGS_CHANGED, settings);
  });
}
