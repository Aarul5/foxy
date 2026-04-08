import { app, BrowserWindow } from "electron";
import * as path from "path";
import { panelWindow } from "./panel-window";
import { notchWindow } from "./notch-window";
import { createTray } from "./tray";
import {
  registerGlobalShortcuts,
  unregisterGlobalShortcuts,
} from "./global-shortcuts";
import { registerIpcHandlers } from "./ipc-handlers";
import { sessionStore } from "./session-store";
import { terminalManager } from "./terminal-manager";
import { settingsManager } from "./settings-manager";
import { vscodeDetector } from "./vscode-detector";
import { allowSleep } from "./sleep-prevention";
import { hookHttpServer } from "./http-server";
import { hookInstaller } from "./hook-installer";
import { permissionManager } from "./permission-manager";
import { notificationStore } from "./notification-store";
import { mascotEngine } from "./mascot-engine";
import { mascotStore } from "./mascot-store";
import { sessionSwitcher } from "./session-switcher";
import { terminalFocus } from "./terminal-focus";
import { HookEventType, TerminalStatus } from "../shared/types";
import { IPC } from "../shared/ipc-channels";

let vscodePollingTimer: ReturnType<typeof setInterval> | null = null;

app.whenReady().then(() => {
  // Register IPC handlers before creating windows
  registerIpcHandlers();

  // Create the panel window
  const panel = panelWindow.create();
  const isDev = !app.isPackaged;

  if (isDev) {
    const loadPanel = (retries = 5) => {
      panel.loadURL("http://localhost:5173").catch((err: Error) => {
        console.error(
          `[Panel] Load failed (${retries} retries left):`,
          err.message,
        );
        if (retries > 0) {
          setTimeout(() => loadPanel(retries - 1), 2000);
        }
      });
    };
    loadPanel();
  } else {
    panel.loadFile(path.join(__dirname, "..", "..", "renderer", "index.html"));
  }

  // Show panel once loaded
  panel.webContents.on("did-finish-load", () => {
    panelWindow.show();
  });

  // Create the notch window
  if (settingsManager.get("showNotch")) {
    const notch = notchWindow.create();
    if (isDev) {
      // Retry loading notch URL in case Vite isn't ready yet
      const loadNotch = (retries = 5) => {
        notch.loadURL("http://localhost:5174").catch((err: Error) => {
          console.error(
            `[Notch] Load failed (${retries} retries left):`,
            err.message,
          );
          if (retries > 0) {
            setTimeout(() => loadNotch(retries - 1), 2000);
          }
        });
      };
      loadNotch();
    } else {
      notch.loadFile(
        path.join(__dirname, "..", "..", "notch-renderer", "index.html"),
      );
    }
    notch.show();

    console.log("[Notch] Window created and shown at", notch.getBounds());

    // Notch click → toggle panel
    notchWindow.onClick(() => panelWindow.toggle());
  }

  // Create system tray
  createTray();

  // Register global shortcuts
  registerGlobalShortcuts();

  // Create default session if none exist
  if (sessionStore.getSessions().length === 0) {
    sessionStore.addSession({ projectName: "Terminal" });
  }

  // Forward notch status from session store
  sessionStore.onChange(() => {
    const status = sessionStore.getAggregateStatus();
    notchWindow.updateStatus(status);
  });

  // Start VS Code detection polling
  if (settingsManager.get("vscodeIntegration")) {
    startVSCodePolling();
  }

  settingsManager.onChange((settings) => {
    if (settings.vscodeIntegration) {
      startVSCodePolling();
    } else {
      stopVSCodePolling();
    }

    if (settings.showNotch) {
      notchWindow.show();
    } else {
      notchWindow.hide();
    }
  });

  // ─── Hook Integration System ─────────────────────────────────
  initHookSystem();

  // ─── Mascot Engine ───────────────────────────────────────────
  const activeMascot = mascotStore.getActiveMascot();
  mascotEngine.loadConfig(activeMascot);

  // Wire session store status to mascot system inputs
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

  // Wire mascot state changes to notch renderer
  mascotEngine.onChange((state) => {
    const notch = notchWindow.getWindow();
    if (notch && !notch.isDestroyed()) {
      notch.webContents.send(IPC.MASCOT_STATE, state);
    }
  });

  // Wire session switcher to notch window
  const notch = notchWindow.getWindow();
  if (notch) {
    sessionSwitcher.setNotchWindow(notch);
  }
});

async function initHookSystem(): Promise<void> {
  try {
    const port = await hookHttpServer.start();
    settingsManager.set("httpPort", port);

    // Auto-install hooks if Claude integration is enabled
    if (
      settingsManager.get("claudeIntegration") &&
      !hookInstaller.isInstalled()
    ) {
      const installed = hookInstaller.install(port);
      settingsManager.set("hookInstalled", installed);
      console.log(
        "[Main] Hook auto-install:",
        installed ? "success" : "failed",
      );
    }

    // ─── Hook event routing ──────────────────────────────────
    hookHttpServer.on("hookEvent", (event: any) => {
      const eventType = event.hook_event_name;

      // Track PIDs for terminal focus
      if (event.terminal_pid || event.shell_pid) {
        terminalFocus.updatePids(
          event.session_id,
          event.terminal_pid,
          event.shell_pid,
        );
      }

      // Create notification for most event types
      notificationStore.addFromHookEvent(event);

      // Trigger mascot event animations
      if (eventType) {
        mascotEngine.triggerEvent(eventType);
      }

      // Update mascot compacting state
      if (eventType === HookEventType.PreCompact) {
        mascotEngine.setSystemInputs({ isCompacting: true });
      } else if (eventType === HookEventType.PostCompact) {
        mascotEngine.setSystemInputs({ isCompacting: false });
      }

      // Forward all events to panel renderer
      const panelWin = panelWindow.getWindow();
      if (panelWin && !panelWin.isDestroyed()) {
        panelWin.webContents.send(IPC.HOOK_EVENT, event);
      }

      // Forward to notch renderer
      const notchWin = notchWindow.getWindow();
      if (notchWin && !notchWin.isDestroyed()) {
        notchWin.webContents.send(IPC.HOOK_EVENT, event);
      }
    });

    // ─── Permission request routing ──────────────────────────
    hookHttpServer.on("permissionRequest", (event: any, resolve: any) => {
      const permission = permissionManager.addPermission(event, resolve);
      if (permission) {
        // Update mascot alert state
        mascotEngine.setSystemInputs({ isAlert: true });
      }
    });

    // When permission queue empties, clear alert
    permissionManager.onChange((queue) => {
      mascotEngine.setSystemInputs({ isAlert: queue.length > 0 });

      // Forward to renderers
      const panelWin = panelWindow.getWindow();
      if (panelWin && !panelWin.isDestroyed()) {
        panelWin.webContents.send(IPC.PERMISSION_CHANGED, queue);
      }
      const notchWin = notchWindow.getWindow();
      if (notchWin && !notchWin.isDestroyed()) {
        notchWin.webContents.send(IPC.PERMISSION_CHANGED, queue);
      }
    });

    // ─── Notification routing ────────────────────────────────
    notificationStore.onChange((items, unreadCount) => {
      const panelWin = panelWindow.getWindow();
      if (panelWin && !panelWin.isDestroyed()) {
        panelWin.webContents.send(IPC.NOTIFICATION_CHANGED, {
          items,
          unreadCount,
        });
      }
    });

    // ─── Mascot input from HTTP ──────────────────────────────
    hookHttpServer.on(
      "mascotInput",
      (name: string, value: boolean | number) => {
        mascotEngine.setInput(name, value);
      },
    );

    // ─── Mascot install from web ─────────────────────────────
    hookHttpServer.on("mascotInstall", async (raw: any) => {
      try {
        let config;
        if (raw.collection && Array.isArray(raw.items)) {
          // Masko.ai format — import with asset caching
          config = await mascotStore.importMaskoCollection(raw);
        } else {
          // Notchy native format
          mascotStore.importMascot(raw);
          config = raw;
        }
        mascotEngine.loadConfig(config);
        console.log("[Main] Mascot installed from web:", config.name);
      } catch (err) {
        console.error("[Main] Failed to install mascot from web:", err);
      }
    });

    console.log(`[Main] Hook system initialized on port ${port}`);
  } catch (err) {
    console.error("[Main] Failed to initialize hook system:", err);
  }
}

function startVSCodePolling(): void {
  if (vscodePollingTimer) return;
  vscodePollingTimer = setInterval(() => {
    try {
      const projects = vscodeDetector.detectProjects();
      for (const project of projects) {
        if (
          !sessionStore.hasSessionForProject(project.path) &&
          !sessionStore.isDismissed(project.path)
        ) {
          sessionStore.addSession({
            projectName: project.name,
            projectPath: project.path,
            workingDirectory: project.path,
          });
        }
      }
    } catch {
      // Ignore detection errors
    }
  }, 5000);
}

function stopVSCodePolling(): void {
  if (vscodePollingTimer) {
    clearInterval(vscodePollingTimer);
    vscodePollingTimer = null;
  }
}

app.on("will-quit", () => {
  unregisterGlobalShortcuts();
  stopVSCodePolling();
  terminalManager.destroyAll();
  hookHttpServer.stop();
  mascotEngine.stop();
  allowSleep();
});

app.on("window-all-closed", () => {
  // Don't quit — we live in the tray
});
