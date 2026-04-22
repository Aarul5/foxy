import { app } from "electron";
import * as path from "path";
import * as fs from "fs";

// Disable GPU acceleration — required for transparent windows + video on Windows.
// Without this, WebM videos with alpha render as invisible against the transparent window.
app.disableHardwareAcceleration();

import { audit } from "./audit-logger";

import { notchWindow } from "./notch-window";
import { createTray, destroyTray } from "./tray";
import {
  registerGlobalShortcuts,
  unregisterGlobalShortcuts,
} from "./global-shortcuts";
import { registerIpcHandlers } from "./ipc-handlers";
import { sessionStore } from "./session-store";
import { settingsManager } from "./settings-manager";
import { allowSleep } from "./sleep-prevention";
import { hookHttpServer } from "./http-server";
import { hookManager } from "./hooks/hook-manager";
import { permissionManager } from "./permission-manager";
import { notificationStore } from "./notification-store";
import { mascotEngine } from "./mascot-engine";
import { mascotStore } from "./mascot-store";
import { terminalFocus } from "./terminal-focus";
import { HookEventType, TerminalStatus } from "../shared/types";
import { IPC } from "../shared/ipc-channels";

app.whenReady().then(() => {
  // Initialize audit logger first
  audit.init();
  audit.appEvent("app.whenReady() fired — starting Notchy");

  registerIpcHandlers();
  audit.appEvent("IPC handlers registered");

  const isDev = !app.isPackaged;
  audit.appEvent("Environment", { isDev, isPackaged: app.isPackaged });

  // Create mascot window
  audit.window("About to call notchWindow.create()");
  const mascot = notchWindow.create();
  audit.window("notchWindow.create() returned", {
    windowId: mascot.id,
    bounds: mascot.getBounds(),
    isVisible: mascot.isVisible(),
  });

  // Pipe ALL renderer console messages to audit log
  mascot.webContents.on("console-message", (_e, level, message) => {
    const levelMap: Record<number, string> = {
      0: "DEBUG",
      1: "INFO",
      2: "WARN",
      3: "ERROR",
    };
    audit.render(`[console.${levelMap[level] || level}] ${message}`);
    // Also keep stdout output for dev
    if (message.includes("NOTCH DEBUG")) console.log(message);
  });
  if (isDev) {
    // Vite is configured with strictPort:true on 5174
    // dev:kill script ensures port is free before Vite starts
    const DEV_URL = "http://localhost:5174";
    audit.url("DEV mode: will load from Vite", { url: DEV_URL });

    const waitForVite = async (attempt = 0): Promise<void> => {
      if (attempt > 30) {
        audit.urlError("Vite not responding after 30 attempts — GIVING UP", {
          url: DEV_URL,
        });
        return;
      }
      const win = notchWindow.getWindow();
      if (!win || win.isDestroyed()) {
        audit.urlError("waitForVite: window gone before load", { attempt });
        return;
      }

      try {
        audit.url(`waitForVite attempt ${attempt}: loading...`, {
          url: DEV_URL,
        });
        await win.loadURL(DEV_URL);
        notchWindow.setLastLoadUrl(DEV_URL);
        audit.url("Vite loadURL SUCCESS", {
          url: DEV_URL,
          attempt,
          windowVisible: win.isVisible(),
          windowBounds: win.getBounds(),
        });
      } catch (err: any) {
        audit.url(`waitForVite: Vite not ready (attempt ${attempt + 1})`, {
          error: err.message,
        });
        await new Promise((r) => setTimeout(r, 1000));
        return waitForVite(attempt + 1);
      }
    };

    waitForVite();
  } else {
    const filePath = path.join(
      __dirname,
      "..",
      "..",
      "notch-renderer",
      "index.html",
    );
    audit.url("PROD mode: loading from file", { filePath });
    mascot.loadFile(filePath);
    notchWindow.setLastLoadUrl(`file://${filePath}`);
  }

  audit.window("Calling mascot.show()");
  mascot.show();
  audit.window("mascot.show() returned", {
    isVisible: mascot.isVisible(),
    bounds: mascot.getBounds(),
  });

  // System tray
  createTray();
  audit.tray("Tray created");

  // Global shortcuts
  registerGlobalShortcuts();
  audit.appEvent("Global shortcuts registered");

  // Session status → mascot engine (reacts to aggregate state across all sessions)
  sessionStore.onChange((sessions) => {
    const hasWorking = sessions.some(
      (s) => s.status === TerminalStatus.Working,
    );
    // isIdle = no sessions actively working.
    // WaitingForInput (PermissionRequest/Elicitation) is handled separately by isAlert,
    // so it should NOT prevent the mascot from going idle.
    const inputs = {
      isWorking: hasWorking,
      isIdle: !hasWorking,
      isAlert: permissionManager.hasPending(),
      sessionCount: sessionStore.getHookSessionCount(),
    };
    // DIAGNOSTIC: log every session's status so we can trace what's contributing
    const sessionDetails = sessions.map((s) => ({
      id: s.id.slice(0, 8),
      status: s.status,
      project: s.projectName,
      hasStarted: s.hasStarted,
    }));
    audit.mascot("sessionStore.onChange → setSystemInputs", {
      totalSessions: sessions.length,
      ...inputs,
      sessions: sessionDetails,
    });
    mascotEngine.setSystemInputs(inputs);
  });

  // Load active mascot config — auto-import bundled Stitch if no custom mascots
  audit.mascot("Loading mascot config (with bundled fallback)");
  loadMascotWithBundledFallback()
    .then(() => {
      const name = mascotStore.getActiveMascotName();
      audit.mascot("Mascot config loaded successfully", { name });
      console.log("[Main] Mascot loaded:", name);
    })
    .catch((err) => {
      audit.appError("Mascot load failed", { error: err.message });
      console.error("[Main] Mascot load failed:", err);
    });

  // Periodic cleanup of stale permission resolvers and ended sessions
  setInterval(() => {
    permissionManager.cleanupExpired();
    sessionStore.cleanupStale();
  }, 30_000);

  // Mascot state → renderer
  mascotEngine.onChange((state) => {
    audit.mascot("Engine state changed → sending to renderer", {
      nodeId: state.currentNodeId,
      nodeName: state.currentNodeName,
      edgeId: state.activeEdgeId,
      isPlaying: state.isPlaying,
      hasNodeAssets: !!(
        state.nodeAssets?.localPath ||
        state.nodeAssets?.transparentImage ||
        state.nodeAssets?.image
      ),
      hasEdgeAssets: !!(
        state.edgeAssets?.transparentVideoWebm ||
        state.edgeAssets?.video ||
        state.edgeAssets?.localVideoPath
      ),
      nodeAssetPaths: state.nodeAssets
        ? {
            localPath: state.nodeAssets.localPath || "(none)",
            transparentImage: state.nodeAssets.transparentImage || "(none)",
            image: state.nodeAssets.image || "(none)",
          }
        : "(no assets)",
      edgeAssetPaths: state.edgeAssets
        ? {
            localVideoPath:
              (state.edgeAssets as any).localVideoPath || "(none)",
            transparentVideoWebm:
              state.edgeAssets.transparentVideoWebm || "(none)",
            video: state.edgeAssets.video || "(none)",
          }
        : "(no assets)",
    });
    notchWindow.safeSend(IPC.MASCOT_STATE, state);
  });

  // Permission queue → renderer + mascot state + window resize
  permissionManager.onChange((queue) => {
    const hasPending = queue.length > 0;
    audit.perm("permissionManager.onChange", {
      queueLength: queue.length,
      hasPending,
      tools: queue.map((p: any) => p.toolName),
    });

    // Resize window to accommodate speech bubble (or shrink back)
    notchWindow.setBubbleVisible(hasPending);

    if (hasPending) {
      mascotEngine.setSystemInputs({ isAlert: true });
    } else {
      // Permission resolved — clear alert, let session state drive working/idle
      const hasWorking = sessionStore
        .getSessions()
        .some((s) => s.status === TerminalStatus.Working);
      mascotEngine.setSystemInputs({
        isAlert: false,
        isWorking: hasWorking,
        isIdle: !hasWorking,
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
  audit.appEvent("Initializing hook system");
  initHookSystem();

  // Cleanup on quit
  app.on("before-quit", () => {
    audit.appEvent("before-quit fired — cleaning up");
    destroyTray();
    allowSleep();
    unregisterGlobalShortcuts();
    audit.close();
  });

  audit.appEvent("Startup sequence complete");
});

async function loadMascotWithBundledFallback(): Promise<void> {
  // If user already has a non-default mascot active, use it
  const mascots = mascotStore.listMascots();
  const hasCustom = mascots.some((m) => m.name !== "default");
  audit.mascot("loadMascotWithBundledFallback", {
    mascotCount: mascots.length,
    names: mascots.map((m) => m.name),
    hasCustom,
  });

  if (hasCustom) {
    const activeName = mascotStore.getActiveMascotName();
    const active = mascotStore.getActiveMascot();
    audit.mascot("Restoring saved mascot preference", {
      savedName: activeName,
      resolvedName: active.name,
      match: activeName === active.name,
    });
    mascotEngine.loadConfig(active);
    return;
  }

  // Auto-import all bundled mascots
  const assetsDir = path.join(__dirname, "..", "..", "..", "assets");
  const bundledMascots = [
    { file: "stitch-gemini-3d.json", label: "Stitch" },
    { file: "sprouty.json", label: "Sprouty" },
    { file: "jackson.json", label: "Jackson" },
  ];

  // Use Stitch as the default active mascot on first run
  const primaryPath = path.join(assetsDir, bundledMascots[0].file);
  audit.mascot("Checking for bundled mascots", {
    assetsDir,
    mascots: bundledMascots.map((m) => ({
      file: m.file,
      exists: fs.existsSync(path.join(assetsDir, m.file)),
    })),
  });

  if (fs.existsSync(primaryPath)) {
    try {
      // Load primary mascot (Stitch) immediately with remote URLs for instant display
      const rawJson = JSON.parse(fs.readFileSync(primaryPath, "utf-8"));
      mascotEngine.loadConfig(rawJson);
      audit.mascot("Primary mascot loaded (remote URLs)", {
        name: rawJson.name,
        nodeCount: rawJson.nodes?.length,
        edgeCount: rawJson.edges?.length,
      });

      // Cache ALL bundled mascots in background
      for (const { file, label } of bundledMascots) {
        const filePath = path.join(assetsDir, file);
        if (!fs.existsSync(filePath)) {
          audit.mascot(`Bundled mascot not found: ${label}`, { filePath });
          continue;
        }
        mascotStore
          .importFromFile(filePath)
          .then((cachedConfig) => {
            audit.mascot(`Bundled mascot cached: ${label}`, {
              name: cachedConfig.name,
            });
            // Activate the primary mascot once cached
            if (file === bundledMascots[0].file) {
              mascotStore.setActiveMascot(cachedConfig.name);
              mascotEngine.loadConfig(cachedConfig);
              audit.mascot("Primary mascot reloaded with cached local assets", {
                name: cachedConfig.name,
              });
            }
          })
          .catch((err) => {
            audit.appError(`Background caching failed for ${label}`, {
              error: err.message,
            });
          });
      }
      return;
    } catch (err: any) {
      audit.appError("Failed to import bundled mascots", {
        error: err.message,
      });
    }
  }

  // Fallback: load default emoji mascot
  audit.mascot("Falling back to default emoji mascot");
  mascotEngine.loadConfig(mascotStore.getActiveMascot());
}

function handleNotificationEvent(_event: any): void {
  // Notification events are informational — they do NOT set alert state.
  // Only PermissionRequest events should trigger "Needs Attention" (via permissionManager).
  // Setting isAlert here caused random flicker when Claude Code fires Notification
  // events during normal operation (typing, processing, etc.).
  // The permissionManager.onChange handler already sets isAlert when permissions arrive.
}

async function initHookSystem(): Promise<void> {
  try {
    audit.hook("Starting HTTP hook server...");
    const port = await hookHttpServer.start();
    settingsManager.set("httpPort", port);
    audit.hook("HTTP hook server started", { port });

    // Install hooks for all enabled CLI integrations
    hookManager.installAll(port);
    audit.hook("hookManager.installAll completed", { port });

    // Route hook events
    hookHttpServer.on("hookEvent", (event: any) => {
      const eventType = event.hook_event_name;
      audit.hook("hookEvent received", {
        eventType,
        sessionId: event.session_id,
        toolName: event.tool_name,
        cwd: event.cwd,
      });

      // Track terminal PIDs for focus-switching
      if (event.terminal_pid || event.shell_pid) {
        terminalFocus.updatePids(
          event.session_id,
          event.terminal_pid,
          event.shell_pid,
        );
      }

      // Auto-create/update session from hook event (multi-session tracking)
      // This updates session status and triggers sessionStore.onChange → mascot engine
      if (event.session_id) {
        sessionStore.processHookEvent(event);
      }

      // Notification store + mascot event trigger
      notificationStore.addFromHookEvent(event);
      if (eventType) mascotEngine.triggerEvent(eventType);

      // When a work event arrives after alert, clear the alert state
      // (but DON'T clear real PermissionRequest permissions — those resolve via HTTP)
      const alertButNoPermissions =
        mascotEngine.getState().inputs["claudeCode::isAlert"] === true &&
        !permissionManager.hasPending();
      if (alertButNoPermissions && eventType !== HookEventType.Notification) {
        mascotEngine.setSystemInputs({ isAlert: false });
      }

      // Handle thinking/compacting state (not tracked per-session in session store)
      switch (eventType) {
        case HookEventType.UserPromptSubmit:
          // User submitted a prompt — Claude is now "thinking" (generating response)
          mascotEngine.setSystemInputs({ isCompacting: true });
          break;
        case HookEventType.PreToolUse:
          // Tool use starting — Claude is now "working", no longer just thinking
          mascotEngine.setSystemInputs({ isCompacting: false });
          break;
        case HookEventType.AssistantResponse:
          // Response complete — clear thinking state
          mascotEngine.setSystemInputs({ isCompacting: false });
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
      audit.perm("PermissionRequest received from hook", {
        toolName: event.tool_name,
        sessionId: event.session_id,
        cwd: event.cwd,
      });

      // Look up project name from session store (if session was auto-created)
      const sessions = sessionStore.getSessions();
      const matchedSession = sessions.find(
        (s) => s.projectPath === event.cwd || s.workingDirectory === event.cwd,
      );
      const projectName = matchedSession?.projectName;

      const permission = permissionManager.addPermission(
        event,
        resolve,
        projectName,
      );
      if (permission) {
        audit.perm("Permission queued", {
          id: permission.id,
          toolName: permission.toolName,
          projectName: permission.projectName,
        });
        mascotEngine.setSystemInputs({ isAlert: true, isWorking: false });
      } else {
        audit.perm("Permission duplicate — skipped");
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

    audit.hook("Hook system fully initialized", { port });
  } catch (err: any) {
    audit.appError("Hook system init FAILED", { error: err.message });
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
  audit.appError("UNCAUGHT EXCEPTION", {
    message: err.message,
    stack: err.stack,
  });
  console.error("[Main] UNCAUGHT EXCEPTION:", err);
});

process.on("unhandledRejection", (reason: any) => {
  audit.appError("UNHANDLED REJECTION", {
    message: reason?.message || String(reason),
    stack: reason?.stack,
  });
  console.error("[Main] UNHANDLED REJECTION:", reason);
});
