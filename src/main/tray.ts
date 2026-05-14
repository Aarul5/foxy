import { Tray, Menu, nativeImage, app, clipboard, dialog } from "electron";
import * as path from "path";
import { sessionStore } from "./session-store";
import { notchWindow } from "./notch-window";
import { notificationStore } from "./notification-store";
import { permissionManager } from "./permission-manager";
import { mascotStore } from "./mascot-store";
import { mascotEngine } from "./mascot-engine";
import { hookManager } from "./hooks/hook-manager";
import { settingsManager } from "./settings-manager";
import { CliProvider } from "../shared/types";
import { usageStore } from "./usage/usage-store";
import { usagePersistence } from "./usage/usage-persistence";

let tray: Tray | null = null;

export function createTray(): Tray {
  const iconPath = path.join(
    __dirname,
    "..",
    "..",
    "..",
    "assets",
    "tray-icon.png",
  );
  let icon: Electron.NativeImage;
  try {
    icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) throw new Error("empty");
  } catch {
    icon = nativeImage.createFromBuffer(createFallbackIcon());
    icon = icon.resize({ width: 16, height: 16 });
  }

  tray = new Tray(icon);
  tray.setToolTip("Foxy — Claude Code Mascot");

  tray.on("click", () => {
    const win = notchWindow.getWindow();
    if (win?.isVisible()) {
      notchWindow.hide();
    } else {
      notchWindow.show();
    }
  });

  tray.on("right-click", () => {
    updateTrayMenu();
  });

  updateTrayMenu();
  return tray;
}

function updateTrayMenu(): void {
  if (!tray) return;

  const sessions = sessionStore.getSessions();
  const aggregate = sessionStore.getAggregateStatus();
  const notifications = notificationStore.getAll().slice(0, 10);
  const pendingPerms = permissionManager.getQueue();
  const mascots = mascotStore.listMascots();
  // Status label
  const statusLabels: Record<string, string> = {
    idle: "Idle",
    working: "Working...",
    waiting: "Waiting for input",
    completed: "Completed",
    interrupted: "Interrupted",
  };

  const sessionCount = sessions.filter(
    (s) => s.hasStarted || s.status !== "idle",
  ).length;
  const sessionLabel = sessionCount > 1 ? ` (${sessionCount} sessions)` : "";

  const template: Electron.MenuItemConstructorOptions[] = [
    // Status
    {
      label: `Claude: ${statusLabels[aggregate] || "Idle"}${sessionLabel}`,
      enabled: false,
    },
    // Per-session status (when multiple sessions)
    ...(sessionCount > 1
      ? sessions
          .filter((s) => s.hasStarted || s.status !== "idle")
          .map((s) => ({
            label: `  ${s.projectName}: ${statusLabels[s.status] || s.status}`,
            enabled: false,
          }))
      : []),
    { type: "separator" },

    // Activity feed
    {
      label: `Activity (${notificationStore.getUnreadCount()} unread)`,
      submenu:
        notifications.length > 0
          ? [
              ...notifications.map((n) => ({
                label:
                  `${n.read ? "  " : "\u25CF "}${n.title} — ${n.body}`.slice(
                    0,
                    60,
                  ),
                enabled: false,
              })),
              { type: "separator" as const },
              {
                label: "Clear all",
                click: () => notificationStore.clearAll(),
              },
            ]
          : [{ label: "No activity yet", enabled: false }],
    },

    // Pending permissions
    ...(pendingPerms.length > 0
      ? [
          {
            label: `Permissions (${pendingPerms.length} pending)`,
            submenu: pendingPerms.map((p, i) => ({
              label: `${p.toolName}: ${p.inputPreview.slice(0, 40)}`,
              submenu: [
                {
                  label: "Allow",
                  click: () => permissionManager.approve(p.id),
                },
                {
                  label: "Deny",
                  click: () => permissionManager.deny(p.id),
                },
              ],
            })),
          } as Electron.MenuItemConstructorOptions,
        ]
      : []),

    { type: "separator" },

    // Mascot selection
    {
      label: "Mascot",
      submenu: [
        ...mascots.map((m) => ({
          label: `${m.isActive ? "\u2713 " : "  "}${m.name}`,
          click: () => {
            mascotStore.setActiveMascot(m.name);
            mascotEngine.loadConfig(mascotStore.getActiveMascot());
            updateTrayMenu(); // Rebuild menu so checkmark reflects new selection
          },
        })),
        { type: "separator" as const },
        {
          label: "Import Masko JSON from clipboard",
          click: async () => {
            try {
              const json = clipboard.readText();
              if (!json.trim()) {
                dialog.showErrorBox("Import Failed", "Clipboard is empty");
                return;
              }
              // Quick sanity check — must look like JSON
              const trimmed = json.trim();
              if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
                dialog.showErrorBox(
                  "Import Failed",
                  `Clipboard does not contain JSON. Found: "${trimmed.substring(0, 50)}..."`,
                );
                return;
              }
              const config = await mascotStore.importFromJson(json);
              mascotStore.setActiveMascot(config.name);
              mascotEngine.loadConfig(config);
              updateTrayMenu();
              dialog.showMessageBox({
                message: `Imported: ${config.name}`,
                type: "info",
              });
            } catch (err: any) {
              dialog.showErrorBox("Import Failed", err.message);
            }
          },
        },
        {
          label: "Import from file...",
          click: async () => {
            try {
              const result = await dialog.showOpenDialog({
                title: "Import Mascot JSON",
                filters: [{ name: "JSON", extensions: ["json"] }],
                properties: ["openFile"],
              });
              if (result.canceled || !result.filePaths.length) return;
              const config = await mascotStore.importFromFile(
                result.filePaths[0],
              );
              mascotStore.setActiveMascot(config.name);
              mascotEngine.loadConfig(config);
              updateTrayMenu();
              dialog.showMessageBox({
                message: `Imported: ${config.name}`,
                type: "info",
              });
            } catch (err: any) {
              dialog.showErrorBox("Import Failed", err.message);
            }
          },
        },
      ],
    },

    // Integrations — per-provider enable/disable + install/uninstall
    {
      label: "Integrations",
      submenu: hookManager.listProviders().map((p) => {
        const integrations = settingsManager.get("integrations") ?? {};
        const integration = integrations[p.id] ?? {
          enabled: false,
          installed: false,
        };

        const submenu: any[] = [
          {
            label: p.status.installed
              ? "\u2713 Hooks installed"
              : "Hooks not installed",
            enabled: false,
          },
          {
            label: integration.enabled ? "\u2713 Enabled" : "  Disabled",
            click: () => {
              const current = settingsManager.get("integrations");
              if (current[p.id]) {
                current[p.id].enabled = !current[p.id].enabled;
                settingsManager.set("integrations", current);
              }
              updateTrayMenu();
            },
          },
          { type: "separator" as const },
          {
            label: "Install Hooks",
            click: () => {
              const port = settingsManager.get("httpPort");
              const ok = hookManager.install(p.id, port);
              const current = settingsManager.get("integrations");
              if (current[p.id]) {
                current[p.id].installed = ok;
                settingsManager.set("integrations", current);
              }
              updateTrayMenu();
            },
          },
          {
            label: "Uninstall Hooks",
            click: () => {
              hookManager.uninstall(p.id);
              const current = settingsManager.get("integrations");
              if (current[p.id]) {
                current[p.id].installed = false;
                settingsManager.set("integrations", current);
              }
              updateTrayMenu();
            },
          },
        ];

        // Claude Code gets a "Runtime" submenu to pick how the hook script
        // is executed. Useful when Node.js isn't on the user's PATH.
        if (p.id === CliProvider.ClaudeCode) {
          const currentRuntime =
            (settingsManager.get("hookRuntime") as string) || "node";
          submenu.push(
            { type: "separator" as const },
            {
              label: "Runtime",
              submenu: [
                {
                  label: "Node.js (requires node on PATH)",
                  type: "radio" as const,
                  checked: currentRuntime === "node",
                  click: () => {
                    const port = settingsManager.get("httpPort");
                    hookManager.setClaudeCodeRuntime("node", port);
                    updateTrayMenu();
                  },
                },
                {
                  label: "PowerShell (built-in, no deps)",
                  type: "radio" as const,
                  checked: currentRuntime === "powershell",
                  click: () => {
                    const port = settingsManager.get("httpPort");
                    hookManager.setClaudeCodeRuntime("powershell", port);
                    updateTrayMenu();
                  },
                },
              ],
            },
          );
        }

        return {
          label: `${p.name}`,
          submenu,
        };
      }),
    },

    // Settings
    {
      label: "Settings",
      submenu: [
        {
          label: "Show Mascot",
          type: "checkbox" as const,
          checked: settingsManager.get("showNotch"),
          click: (menuItem: Electron.MenuItem) => {
            settingsManager.set("showNotch", menuItem.checked);
            if (menuItem.checked) notchWindow.show();
            else notchWindow.hide();
          },
        },
        {
          label: "Overlay Size",
          submenu: (["XXS", "XS", "S", "M", "L", "XL"] as const).map(
            (size) => ({
              label: size,
              type: "radio" as const,
              checked: settingsManager.get("overlaySize") === size,
              click: () => {
                settingsManager.set("overlaySize", size);
                notchWindow.resize(size);
              },
            }),
          ),
        },
        {
          label: "Show Model Name",
          type: "checkbox" as const,
          checked: usagePersistence.get().showModelInfo ?? true,
          click: (menuItem: Electron.MenuItem) => {
            usageStore.setShowModelInfo(menuItem.checked);
            updateTrayMenu();
          },
        },
        {
          label: settingsManager.get("notificationSoundsEnabled")
            ? "\u2713 Notification Sounds"
            : "  Notification Sounds",
          click: () => {
            settingsManager.set(
              "notificationSoundsEnabled",
              !settingsManager.get("notificationSoundsEnabled"),
            );
          },
        },
        { type: "separator" as const },
        {
          label: "Auto-approve permissions (10s)",
          type: "checkbox" as const,
          checked: settingsManager.get("autoApproveEnabled"),
          click: (menuItem: Electron.MenuItem) => {
            settingsManager.set("autoApproveEnabled", menuItem.checked);
          },
        },
        {
          label: "Auto-expand alerts",
          type: "checkbox" as const,
          checked: settingsManager.get("autoExpandAlerts") ?? false,
          click: (menuItem: Electron.MenuItem) => {
            settingsManager.set("autoExpandAlerts", menuItem.checked);
          },
        },
      ],
    },

    // Usage tracking
    {
      label: "Usage",
      submenu: (() => {
        const state = usageStore.getState();
        const p = usagePersistence.get();
        const pct = state ? `${state.currentPercent.toFixed(1)}%` : "—";
        const resetLabel = (() => {
          if (!state?.blockResetAt) return "Block: —";
          const mins = Math.round((state.blockResetAt - Date.now()) / 60_000);
          if (mins <= 0) return "Block: resetting…";
          const h = Math.floor(mins / 60);
          const m = mins % 60;
          return `Block resets in ${h > 0 ? `${h}h ` : ""}${m}m`;
        })();

        return [
          { label: `Block usage: ${pct}`, enabled: false },
          { label: resetLabel, enabled: false },
          { type: "separator" as const },
          {
            label: "Usage details…",
            click: () => usageStore.openPanel(),
          },
          { type: "separator" as const },
          {
            label: p.showUsage ? "✓ Show usage meter" : "  Show usage meter",
            type: "checkbox" as const,
            checked: p.showUsage,
            click: () => {
              usageStore.setShowUsage(!p.showUsage);
              updateTrayMenu();
            },
          },
          {
            label: p.pollingEnabled ? "✓ Live polling" : "  Live polling",
            click: () => {
              usageStore.setPolling(!p.pollingEnabled);
              updateTrayMenu();
            },
          },
          {
            label: "Snooze alerts 1h",
            click: () => usageStore.snooze(),
          },
          {
            label: "Baseline (5-hour budget)",
            submenu: [
              {
                label: "Auto (calibrates from usage history)",
                type: "radio" as const,
                checked: p.baselineMode === "auto",
                click: () => usageStore.setBaseline("auto"),
              },
              {
                label: "$2 / block  (light use)",
                type: "radio" as const,
                checked: p.baselineMode === 2,
                click: () => usageStore.setBaseline(2),
              },
              {
                label: "$5 / block  (moderate)",
                type: "radio" as const,
                checked: p.baselineMode === 5,
                click: () => usageStore.setBaseline(5),
              },
              {
                label: "$10 / block  (heavy)",
                type: "radio" as const,
                checked: p.baselineMode === 10,
                click: () => usageStore.setBaseline(10),
              },
              {
                label: "$20 / block  (Claude Max)",
                type: "radio" as const,
                checked: p.baselineMode === 20,
                click: () => usageStore.setBaseline(20),
              },
              {
                label: "$25 / block",
                type: "radio" as const,
                checked: p.baselineMode === 25,
                click: () => usageStore.setBaseline(25),
              },
              {
                label: "$30 / block",
                type: "radio" as const,
                checked: p.baselineMode === 30,
                click: () => usageStore.setBaseline(30),
              },
              {
                label: "$35 / block",
                type: "radio" as const,
                checked: p.baselineMode === 35,
                click: () => usageStore.setBaseline(35),
              },
              {
                label: "$40 / block",
                type: "radio" as const,
                checked: p.baselineMode === 40,
                click: () => usageStore.setBaseline(40),
              },
              {
                label: "$45 / block",
                type: "radio" as const,
                checked: p.baselineMode === 45,
                click: () => usageStore.setBaseline(45),
              },
              {
                label: "$50 / block",
                type: "radio" as const,
                checked: p.baselineMode === 50,
                click: () => usageStore.setBaseline(50),
              },
            ],
          },
        ];
      })(),
    },

    { type: "separator" },
    {
      label: "Quit Foxy",
      click: () => app.quit(),
    },
  ];

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createFallbackIcon(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAJ0lEQVQ4y2N4wMDwn4EIwMSABxClmRhNFBhAX8P+MzAwMFDFAADnhQQB8efnFgAAAABJRU5ErkJggg==",
    "base64",
  );
}

export function destroyTray(): void {
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

export { tray };
