import { app } from "electron";
import * as path from "path";
import { notchWindow } from "./notch-window";
import { createTray } from "./tray";
import {
  registerGlobalShortcuts,
  unregisterGlobalShortcuts,
} from "./global-shortcuts";
import { registerIpcHandlers } from "./ipc-handlers";
import { sessionStore } from "./session-store";
import { settingsManager } from "./settings-manager";
import { allowSleep } from "./sleep-prevention";
import { hookHttpServer } from "./http-server";
import { hookInstaller } from "./hook-installer";
import { permissionManager } from "./permission-manager";
import { notificationStore } from "./notification-store";
import { mascotEngine } from "./mascot-engine";
import { mascotStore } from "./mascot-store";
import { terminalFocus } from "./terminal-focus";
import { HookEventType, TerminalStatus } from "../shared/types";
import { IPC } from "../shared/ipc-channels";

app.whenReady().then(() => {
  registerIpcHandlers();

  const isDev = !app.isPackaged;

  // Create mascot window
  const mascot = notchWindow.create();
  if (isDev) {
    const loadMascot = (retries = 5) => {
      mascot.loadURL("http://localhost:5174").catch((err: Error) => {
        console.error(
          `[Mascot] Load failed (${retries} retries left):`,
          err.message,
        );
        if (retries > 0) setTimeout(() => loadMascot(retries - 1), 2000);
      });
    };
    loadMascot();
  } else {
    mascot.loadFile(
      path.join(__dirname, "..", "..", "notch-renderer", "index.html"),
    );
  }
  mascot.show();

  // System tray
  createTray();

  // Global shortcuts
  registerGlobalShortcuts();

  // Create default session if none
  if (sessionStore.getSessions().length === 0) {
    sessionStore.addSession({ projectName: "Terminal" });
  }

  // Session status → mascot engine
  sessionStore.onChange((sessions) => {
    const hasWorking = sessions.some(
      (s) => s.status === TerminalStatus.Working,
    );
    const hasWaiting = sessions.some(
      (s) => s.status === TerminalStatus.WaitingForInput,
    );
    mascotEngine.setSystemInputs({
      isWorking: hasWorking,
      isIdle: !hasWorking && !hasWaiting,
      isAlert: permissionManager.hasPending(),
      sessionCount: sessions.length,
    });
  });

  // Load active mascot config
  const activeMascot = mascotStore.getActiveMascot();
  mascotEngine.loadConfig(activeMascot);

  // Mascot state → renderer
  mascotEngine.onChange((state) => {
    notchWindow.safeSend(IPC.MASCOT_STATE, state);
  });

  // Permission queue → renderer
  permissionManager.onChange((queue) => {
    mascotEngine.setSystemInputs({ isAlert: queue.length > 0 });
    notchWindow.safeSend(IPC.PERMISSION_CHANGED, queue);
  });

  // Notification changes → renderer (for potential future use)
  notificationStore.onChange((items, unreadCount) => {
    notchWindow.safeSend(IPC.NOTIFICATION_CHANGED, { items, unreadCount });
  });

  // Hook system
  initHookSystem();
});

async function initHookSystem(): Promise<void> {
  try {
    const port = await hookHttpServer.start();
    settingsManager.set("httpPort", port);

    if (
      settingsManager.get("claudeIntegration") &&
      !hookInstaller.isInstalled()
    ) {
      const installed = hookInstaller.install(port);
      settingsManager.set("hookInstalled", installed);
    }

    // Route hook events
    hookHttpServer.on("hookEvent", (event: any) => {
      const eventType = event.hook_event_name;

      if (event.terminal_pid || event.shell_pid) {
        terminalFocus.updatePids(
          event.session_id,
          event.terminal_pid,
          event.shell_pid,
        );
      }

      notificationStore.addFromHookEvent(event);
      if (eventType) mascotEngine.triggerEvent(eventType);

      if (eventType === HookEventType.PreCompact) {
        mascotEngine.setSystemInputs({ isCompacting: true });
      } else if (eventType === HookEventType.PostCompact) {
        mascotEngine.setSystemInputs({ isCompacting: false });
      }

      notchWindow.safeSend(IPC.HOOK_EVENT, event);
    });

    // Permission requests
    hookHttpServer.on("permissionRequest", (event: any, resolve: any) => {
      const permission = permissionManager.addPermission(event, resolve);
      if (permission) mascotEngine.setSystemInputs({ isAlert: true });
    });

    // Mascot input from HTTP
    hookHttpServer.on(
      "mascotInput",
      (name: string, value: boolean | number) => {
        mascotEngine.setInput(name, value);
      },
    );

    // Mascot install from web
    hookHttpServer.on("mascotInstall", async (raw: any) => {
      try {
        let config;
        if (raw.collection && Array.isArray(raw.items)) {
          config = await mascotStore.importMaskoCollection(raw);
        } else {
          mascotStore.importMascot(raw);
          config = raw;
        }
        mascotEngine.loadConfig(config);
      } catch (err) {
        console.error("[Main] Mascot install failed:", err);
      }
    });

    console.log(`[Main] Hook system on port ${port}`);
  } catch (err) {
    console.error("[Main] Hook system init failed:", err);
  }
}

app.on("will-quit", () => {
  unregisterGlobalShortcuts();
  hookHttpServer.stop();
  mascotEngine.stop();
  allowSleep();
});

app.on("window-all-closed", () => {
  // Don't quit — we live in the tray
});
