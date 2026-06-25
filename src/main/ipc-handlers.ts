import { ipcMain } from "electron";
import { IPC } from "../shared/ipc-channels";
import { settingsManager } from "./settings-manager";
import { CliProvider, PermissionAction } from "../shared/types";
import { hookManager } from "./hooks/hook-manager";
import { permissionManager } from "./permission-manager";
import { notificationStore } from "./notification-store";
import { mascotEngine } from "./mascot-engine";
import { mascotStore } from "./mascot-store";
import { notchWindow } from "./notch-window";
import { usageStore } from "./usage/usage-store";
import { agentConnectorService } from "./agent/connector-service";

export function registerIpcHandlers(): void {
  // --- Window size info ---
  ipcMain.handle(IPC.WINDOW_SIZE_INFO, () => notchWindow.getSizeInfo());
  ipcMain.on(IPC.WINDOW_SET_BUBBLE_EXPANDED, (_e, expanded: boolean) => {
    let contentLength = 0;
    if (expanded) {
      const top = permissionManager.getQueue()[0];
      if (top) {
        contentLength = JSON.stringify(top.toolInput ?? {}).length;
      }
    }
    notchWindow.setBubbleExpanded(expanded, contentLength);
  });

  // --- Settings ---
  ipcMain.handle(IPC.SETTINGS_GET, () => settingsManager.getAll());

  ipcMain.on(IPC.SETTINGS_SET, (_e, key: string, value: unknown) => {
    settingsManager.set(
      key as keyof typeof settingsManager extends never ? string : any,
      value as any,
    );
  });

  // --- Hooks ---
  ipcMain.handle(IPC.HOOK_INSTALL, (_e, providerId?: string) => {
    const port = settingsManager.get("httpPort");
    const id = (providerId as CliProvider) || CliProvider.ClaudeCode;
    const success = hookManager.install(id, port);
    const integrations = settingsManager.get("integrations");
    if (integrations[id]) {
      integrations[id].installed = success;
      settingsManager.set("integrations", integrations);
    }
    return { success };
  });

  ipcMain.handle(IPC.HOOK_UNINSTALL, (_e, providerId?: string) => {
    const id = (providerId as CliProvider) || CliProvider.ClaudeCode;
    const success = hookManager.uninstall(id);
    const integrations = settingsManager.get("integrations");
    if (integrations[id]) {
      integrations[id].installed = !success;
      settingsManager.set("integrations", integrations);
    }
    return { success };
  });

  ipcMain.handle(IPC.HOOK_INSTALL_STATUS, (_e, providerId?: string) => {
    if (providerId) {
      return hookManager.getStatus(providerId as CliProvider);
    }
    return hookManager.getAllStatuses();
  });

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

  // Open a prep artifact (.md) in the OS default app.
  ipcMain.handle(IPC.AGENT_OPEN_FILE, async (_e, filePath: string) => {
    const { shell } = await import("electron");
    const err = await shell.openPath(filePath);
    return { ok: !err, error: err || undefined };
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

  // --- Usage tracking ---
  ipcMain.handle(IPC.USAGE_GET_STATE, () => usageStore.getState());
  ipcMain.handle(IPC.USAGE_GET_SETTINGS, () => usageStore.getSettings());

  ipcMain.handle(IPC.USAGE_REFRESH, async () => {
    await usageStore.refresh();
    return usageStore.getState();
  });

  ipcMain.on(IPC.USAGE_OPEN_PANEL, () => usageStore.openPanel());

  ipcMain.on(
    IPC.USAGE_SET_POLLING,
    (_e, enabled: boolean, intervalActive?: number, intervalIdle?: number) => {
      usageStore.setPolling(enabled, intervalActive, intervalIdle);
    },
  );

  ipcMain.on(IPC.USAGE_SET_BASELINE, (_e, mode: "auto" | number) => {
    usageStore.setBaseline(mode);
  });

  ipcMain.on(
    IPC.USAGE_SET_QUIET_HOURS,
    (_e, enabled: boolean, from?: string, to?: string) => {
      usageStore.setQuietHours(enabled, from, to);
    },
  );

  ipcMain.on(IPC.USAGE_SNOOZE, () => usageStore.snooze());
  ipcMain.on(IPC.USAGE_CLEAR_SNOOZE, () => usageStore.clearSnooze());
  ipcMain.on(IPC.USAGE_SET_SHOW, (_e, enabled: boolean) =>
    usageStore.setShowUsage(enabled),
  );
  ipcMain.on(IPC.USAGE_SET_SHOW_MODEL, (_e, enabled: boolean) =>
    usageStore.setShowModelInfo(enabled),
  );

  // --- Agent connectors ---
  ipcMain.handle(IPC.CONNECTOR_LIST, () =>
    agentConnectorService.listConnectors(),
  );
  ipcMain.handle(IPC.CONNECTOR_SIGN_IN, (_e, id: string) =>
    agentConnectorService.signIn(id),
  );
  ipcMain.handle(IPC.CONNECTOR_DISCONNECT, (_e, id: string, account: string) =>
    agentConnectorService.disconnect(id, account),
  );
  ipcMain.handle(
    IPC.CONNECTOR_SET_CONFIG,
    (_e, clientId: string, tenant: string) =>
      agentConnectorService.setMsGraphConfig(clientId, tenant),
  );
  ipcMain.handle(IPC.CONNECTOR_SYNC_CALENDAR, (_e, account: string) =>
    agentConnectorService.syncCalendar(account),
  );
  ipcMain.handle(
    IPC.CONNECTOR_SET_AUTO_SYNC,
    (_e, enabled: boolean, intervalMin: number) =>
      agentConnectorService.setAutoSync(enabled, intervalMin),
  );
}
