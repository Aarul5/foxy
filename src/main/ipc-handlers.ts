import { ipcMain, BrowserWindow } from "electron";
import { IPC } from "../shared/ipc-channels";
import { sessionStore } from "./session-store";
import { terminalManager } from "./terminal-manager";
import { settingsManager } from "./settings-manager";
import { checkpointManager } from "./checkpoint-manager";
import { panelWindow } from "./panel-window";
import { TerminalStatus, PermissionAction } from "../shared/types";
import { preventSleep, allowSleep } from "./sleep-prevention";
import { hookInstaller } from "./hook-installer";
import { permissionManager } from "./permission-manager";
import { notificationStore } from "./notification-store";
import { mascotEngine } from "./mascot-engine";
import { mascotStore } from "./mascot-store";
import { sessionSwitcher } from "./session-switcher";
import { terminalFocus } from "./terminal-focus";

export function registerIpcHandlers(): void {
  // --- Sessions ---
  ipcMain.handle(IPC.SESSION_LIST, () => ({
    sessions: sessionStore.getSessions(),
    activeSessionId: sessionStore.getActiveSessionId(),
    isPinned: sessionStore.getIsPinned(),
  }));

  ipcMain.handle(IPC.SESSION_ADD, (_e, opts) => {
    const session = sessionStore.addSession(opts);
    return session;
  });

  ipcMain.on(IPC.SESSION_REMOVE, (_e, id: string) => {
    terminalManager.destroy(id);
    sessionStore.removeSession(id);
  });

  ipcMain.on(IPC.SESSION_SET_ACTIVE, (_e, id: string) => {
    sessionStore.setActive(id);
  });

  // --- Terminal ---
  ipcMain.on(IPC.TERMINAL_CREATE, (_e, sessionId: string) => {
    const session = sessionStore.getSessions().find((s) => s.id === sessionId);
    if (session) {
      terminalManager.createTerminal(session);
    }
  });

  ipcMain.on(IPC.TERMINAL_INPUT, (_e, sessionId: string, data: string) => {
    terminalManager.write(sessionId, data);
  });

  ipcMain.on(
    IPC.TERMINAL_RESIZE,
    (_e, sessionId: string, cols: number, rows: number) => {
      terminalManager.resize(sessionId, cols, rows);
    },
  );

  ipcMain.on(IPC.TERMINAL_DESTROY, (_e, sessionId: string) => {
    terminalManager.destroy(sessionId);
  });

  // --- Panel ---
  ipcMain.on(IPC.PANEL_TOGGLE, () => panelWindow.toggle());
  ipcMain.on(IPC.PANEL_SHOW, () => panelWindow.show());
  ipcMain.on(IPC.PANEL_HIDE, () => panelWindow.hide());
  ipcMain.on(IPC.PANEL_PIN_TOGGLE, () => {
    const newPinned = !sessionStore.getIsPinned();
    sessionStore.setIsPinned(newPinned);
    panelWindow.setPinned(newPinned);
  });
  ipcMain.on(IPC.PANEL_EXPAND_TOGGLE, () => panelWindow.toggleExpand());

  // --- Settings ---
  ipcMain.handle(IPC.SETTINGS_GET, () => settingsManager.getAll());

  ipcMain.on(IPC.SETTINGS_SET, (_e, key: string, value: unknown) => {
    settingsManager.set(key as any, value as any);
  });

  // --- Checkpoints ---
  ipcMain.handle(
    IPC.CHECKPOINT_CREATE,
    (_e, projectPath: string, projectName: string) => {
      try {
        return {
          success: true,
          checkpoint: checkpointManager.createCheckpoint(
            projectPath,
            projectName,
          ),
        };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    },
  );

  ipcMain.handle(
    IPC.CHECKPOINT_LIST,
    (_e, projectPath: string, projectName: string) => {
      return checkpointManager.listCheckpoints(projectPath, projectName);
    },
  );

  ipcMain.handle(
    IPC.CHECKPOINT_RESTORE,
    (_e, commitHash: string, projectPath: string) => {
      try {
        checkpointManager.restoreCheckpoint(commitHash, projectPath);
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    },
  );

  // --- Forward terminal data to renderer ---
  terminalManager.onData((sessionId, data) => {
    const win = panelWindow.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.TERMINAL_DATA, sessionId, data);
    }
  });

  // --- Session state changes → renderer + sleep management ---
  sessionStore.onChange((sessions, activeId) => {
    const win = panelWindow.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.SESSION_STATE_CHANGED, {
        sessions,
        activeSessionId: activeId,
      });
    }

    // Sleep prevention based on aggregate status
    const hasWorking = sessions.some(
      (s) => s.status === TerminalStatus.Working,
    );
    if (hasWorking) {
      preventSleep();
    } else {
      allowSleep();
    }
  });

  // --- Settings changes → renderer ---
  settingsManager.onChange((settings) => {
    const win = panelWindow.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.SETTINGS_CHANGED, settings);
    }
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
      const config = mascotStore.getActiveMascot();
      mascotEngine.loadConfig(config);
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
    if (removed) {
      const active = mascotStore.getActiveMascot();
      mascotEngine.loadConfig(active);
    }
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
}
