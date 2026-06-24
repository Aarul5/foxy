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

// Dollar-per-block presets for the usage baseline radio list.
const BASELINE_OPTIONS: { amount: number; hint?: string }[] = [
  { amount: 2, hint: "light use" },
  { amount: 5, hint: "moderate" },
  { amount: 10, hint: "heavy" },
  { amount: 20, hint: "Claude Max" },
  { amount: 25 },
  { amount: 30 },
  { amount: 35 },
  { amount: 40 },
  { amount: 45 },
  { amount: 50 },
];

// Selectable auto-approve countdown durations (seconds).
const AUTO_APPROVE_DELAYS = [10, 20, 30, 40, 50];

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

  // Rebuild the menu whenever the underlying data changes. The context menu
  // attached via setContextMenu is shown by the OS as-is on right-click —
  // a rebuild inside the right-click handler only takes effect the NEXT time
  // the menu opens, which is why the status used to show stale "Idle".
  // Debounced: hook events can arrive in bursts (several per second).
  let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleRebuild = () => {
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      rebuildTimer = null;
      updateTrayMenu();
    }, 250);
  };
  sessionStore.onChange(scheduleRebuild);
  permissionManager.onChange(scheduleRebuild);
  notificationStore.onChange(scheduleRebuild);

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
  const autoApproveDelay = settingsManager.get("autoApproveDelay") ?? 20;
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
    // Per-session status — listed whenever any session is active
    ...(sessionCount > 0
      ? sessions
          .filter((s) => s.hasStarted || s.status !== "idle")
          .map((s) => ({
            label: `  ${s.projectName}: ${statusLabels[s.status] || s.status}`,
            enabled: false,
          }))
      : []),
    { type: "separator" },

    // Open the full window (Usage / Connectors / Settings tabs)
    {
      label: "Open Settings…",
      click: () => usageStore.openPanel(),
    },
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
          label: m.name,
          type: "radio" as const,
          checked: m.isActive,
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
              ? "Hooks installed"
              : "Hooks not installed",
            enabled: false,
          },
          {
            label: "Enabled",
            type: "checkbox" as const,
            checked: integration.enabled,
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

    // Settings \u2014 grouped: Appearance (what you see) / Behavior (how it acts)
    {
      label: "Settings",
      submenu: [
        { label: "Appearance", enabled: false },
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
          label: "Show Model Name",
          type: "checkbox" as const,
          checked: usagePersistence.get().showModelInfo ?? true,
          click: (menuItem: Electron.MenuItem) => {
            usageStore.setShowModelInfo(menuItem.checked);
            updateTrayMenu();
          },
        },
        {
          label: "Mascot Size",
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
        { type: "separator" as const },
        { label: "Behavior", enabled: false },
        {
          label: "Notification Sounds",
          type: "checkbox" as const,
          checked: settingsManager.get("notificationSoundsEnabled"),
          click: (menuItem: Electron.MenuItem) => {
            settingsManager.set("notificationSoundsEnabled", menuItem.checked);
          },
        },
        {
          label: `Auto-approve Permissions (${autoApproveDelay}s)`,
          type: "checkbox" as const,
          checked: settingsManager.get("autoApproveEnabled"),
          click: (menuItem: Electron.MenuItem) => {
            settingsManager.set("autoApproveEnabled", menuItem.checked);
            updateTrayMenu();
          },
        },
        {
          label: "Auto-approve Delay",
          submenu: AUTO_APPROVE_DELAYS.map((seconds) => ({
            label: `${seconds}s`,
            type: "radio" as const,
            checked: autoApproveDelay === seconds,
            click: () => {
              settingsManager.set("autoApproveDelay", seconds);
              updateTrayMenu();
            },
          })),
        },
        {
          label: "Auto-expand Alerts",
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
            label: "Show Usage Meter",
            type: "checkbox" as const,
            checked: p.showUsage,
            click: () => {
              usageStore.setShowUsage(!p.showUsage);
              updateTrayMenu();
            },
          },
          {
            label: "Live Polling",
            type: "checkbox" as const,
            checked: p.pollingEnabled,
            click: () => {
              usageStore.setPolling(!p.pollingEnabled);
              updateTrayMenu();
            },
          },
          {
            label: "Snooze Alerts 1h",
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
              ...BASELINE_OPTIONS.map(({ amount, hint }) => ({
                label: `$${amount} / block${hint ? `  (${hint})` : ""}`,
                type: "radio" as const,
                checked: p.baselineMode === amount,
                click: () => usageStore.setBaseline(amount),
              })),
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
