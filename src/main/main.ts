import { app } from "electron";
import * as path from "path";
import * as fs from "fs";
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
    // Try ports 5174-5180 in case Vite auto-incremented
    const DEV_PORTS = [5174, 5175, 5176, 5177, 5178, 5179, 5180];
    let portIndex = 0;
    const loadMascot = (retries = 10) => {
      const port = DEV_PORTS[portIndex % DEV_PORTS.length];
      mascot.loadURL(`http://localhost:${port}`).catch((err: Error) => {
        console.error(
          `[Mascot] Load failed on port ${port} (${retries} retries left):`,
          err.message,
        );
        if (retries > 0) {
          portIndex++;
          setTimeout(() => loadMascot(retries - 1), 1500);
        }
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

  // Load active mascot config — auto-import bundled Stitch if no custom mascots
  loadMascotWithBundledFallback()
    .then(() =>
      console.log("[Main] Mascot loaded:", mascotStore.getActiveMascotName()),
    )
    .catch((err) => console.error("[Main] Mascot load failed:", err));

  // Periodic cleanup of stale permission resolvers (handles Claude Code disconnect)
  setInterval(() => permissionManager.cleanupExpired(), 30_000);

  // Mascot state → renderer
  mascotEngine.onChange((state) => {
    notchWindow.safeSend(IPC.MASCOT_STATE, state);
  });

  // Permission queue → renderer + mascot state
  permissionManager.onChange((queue) => {
    if (queue.length > 0) {
      mascotEngine.setSystemInputs({ isAlert: true });
    } else {
      // Permission resolved — clear alert and transition to working
      // (Claude Code resumes after approval, so it's working now)
      mascotEngine.setSystemInputs({
        isAlert: false,
        isWorking: true,
        isIdle: false,
      });
    }
    notchWindow.safeSend(IPC.PERMISSION_CHANGED, queue);
  });

  // Notification changes → renderer
  notificationStore.onChange((items, unreadCount) => {
    notchWindow.safeSend(IPC.NOTIFICATION_CHANGED, { items, unreadCount });
  });

  // Settings changes → renderer
  settingsManager.onChange((settings) => {
    notchWindow.safeSend(IPC.SETTINGS_CHANGED, settings);
  });

  // Hook system
  initHookSystem();
});

async function loadMascotWithBundledFallback(): Promise<void> {
  // If user already has a non-default mascot active, use it
  const mascots = mascotStore.listMascots();
  const hasCustom = mascots.some((m) => m.name !== "default");

  if (hasCustom) {
    const active = mascotStore.getActiveMascot();
    mascotEngine.loadConfig(active);
    return;
  }

  // Try to auto-import bundled Stitch Gemini 3D JSON
  const bundledPath = path.join(
    __dirname,
    "..",
    "..",
    "..",
    "assets",
    "stitch-gemini-3d.json",
  );
  if (fs.existsSync(bundledPath)) {
    try {
      console.log("[Main] Auto-importing bundled Stitch Gemini 3D mascot...");
      // Load the raw JSON immediately so mascot shows right away (with remote URLs)
      const rawJson = JSON.parse(fs.readFileSync(bundledPath, "utf-8"));
      mascotEngine.loadConfig(rawJson);
      console.log(
        "[Main] Stitch mascot loaded (remote URLs, caching in background)",
      );

      // Cache assets in background, then reload with local paths
      mascotStore
        .importFromFile(bundledPath)
        .then((cachedConfig) => {
          mascotStore.setActiveMascot(cachedConfig.name);
          mascotEngine.loadConfig(cachedConfig);
          console.log("[Main] Stitch mascot reloaded with cached assets");
        })
        .catch((err) => {
          console.error("[Main] Background asset caching failed:", err);
        });
      return;
    } catch (err) {
      console.error("[Main] Failed to import bundled mascot:", err);
    }
  }

  // Fallback: load default emoji mascot
  mascotEngine.loadConfig(mascotStore.getActiveMascot());
}

function handleNotificationEvent(_event: any): void {
  // Notification events signal "needs attention" but DON'T create blocking permissions.
  // The actual blocking flow comes from PermissionRequest hook events (separate path).
  // Here we just set the alert state for the mascot animation.
  // If a PermissionRequest follows (which it usually does), it will create the real
  // blocking permission with Allow/Deny in the speech bubble.
  mascotEngine.setSystemInputs({ isAlert: true, isWorking: false });
}

async function initHookSystem(): Promise<void> {
  try {
    const port = await hookHttpServer.start();
    settingsManager.set("httpPort", port);

    if (settingsManager.get("claudeIntegration")) {
      if (!hookInstaller.isInstalled()) {
        const installed = hookInstaller.install(port);
        settingsManager.set("hookInstalled", installed);
      } else {
        // Always update the hook script with current port
        hookInstaller.updatePort(port);
      }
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

      // When a work event arrives after alert, clear the alert state
      // (but DON'T clear real PermissionRequest permissions — those resolve via HTTP)
      // Only clear the alert animation; real permissions stay until Allow/Deny is clicked
      const alertButNoPermissions =
        mascotEngine.getState().inputs["claudeCode::isAlert"] === true &&
        !permissionManager.hasPending();
      if (alertButNoPermissions && eventType !== HookEventType.Notification) {
        mascotEngine.setSystemInputs({ isAlert: false });
      }

      switch (eventType) {
        case HookEventType.PreToolUse:
        case HookEventType.SubagentStart:
          mascotEngine.setSystemInputs({ isWorking: true, isIdle: false });
          break;
        case HookEventType.Stop:
        case HookEventType.SessionEnd:
        case HookEventType.TaskCompleted:
          mascotEngine.setSystemInputs({ isWorking: false, isIdle: true });
          break;
        case HookEventType.PostToolUse:
        case HookEventType.SubagentStop:
          break;
        case HookEventType.PreCompact:
          mascotEngine.setSystemInputs({ isCompacting: true });
          break;
        case HookEventType.PostCompact:
          mascotEngine.setSystemInputs({ isCompacting: false });
          break;
        case HookEventType.Notification:
          handleNotificationEvent(event);
          break;
      }

      notchWindow.safeSend(IPC.HOOK_EVENT, event);
    });

    // Permission requests (blocking — from PermissionRequest hook)
    hookHttpServer.on("permissionRequest", (event: any, resolve: any) => {
      console.log(
        `[Main] PermissionRequest received: ${event.tool_name || "unknown"}`,
      );
      const permission = permissionManager.addPermission(event, resolve);
      if (permission) {
        console.log(
          `[Main] Permission queued: ${permission.id} (${permission.toolName})`,
        );
        mascotEngine.setSystemInputs({ isAlert: true, isWorking: false });
      } else {
        console.log("[Main] Permission was duplicate — skipped");
      }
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
          config = await mascotStore.importMascot(raw);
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

process.on("uncaughtException", (err) => {
  console.error("[Main] UNCAUGHT EXCEPTION:", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("[Main] UNHANDLED REJECTION:", reason);
});
