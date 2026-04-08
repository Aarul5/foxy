import { Tray, Menu, nativeImage, app } from "electron";
import * as path from "path";
import { sessionStore } from "./session-store";
import { panelWindow } from "./panel-window";

let tray: Tray | null = null;

export function createTray(): Tray {
  // Create a simple 16x16 icon programmatically if asset doesn't exist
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
    // Create a simple circle icon as fallback
    icon = nativeImage.createFromBuffer(createFallbackIcon());
    icon = icon.resize({ width: 16, height: 16 });
  }

  tray = new Tray(icon);
  tray.setToolTip("Notchy — Claude Code Terminal");

  tray.on("click", () => {
    panelWindow.toggle();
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
  const activeId = sessionStore.getActiveSessionId();

  const sessionItems: Electron.MenuItemConstructorOptions[] = sessions.map(
    (s) => ({
      label: `${s.id === activeId ? "● " : "  "}${s.projectName}`,
      click: () => {
        sessionStore.setActive(s.id);
        panelWindow.show();
      },
    }),
  );

  const template: Electron.MenuItemConstructorOptions[] = [
    ...sessionItems,
    ...(sessionItems.length > 0 ? [{ type: "separator" as const }] : []),
    {
      label: "New Session",
      click: () => {
        sessionStore.addSession();
        panelWindow.show();
      },
    },
    { type: "separator" },
    {
      label: "Snooze Overlay",
      submenu: [
        {
          label: "15 minutes",
          click: () => {
            const { settingsManager } = require("./settings-manager");
            settingsManager.set("snoozedUntil", Date.now() + 15 * 60 * 1000);
          },
        },
        {
          label: "1 hour",
          click: () => {
            const { settingsManager } = require("./settings-manager");
            settingsManager.set("snoozedUntil", Date.now() + 60 * 60 * 1000);
          },
        },
        {
          label: "Indefinite",
          click: () => {
            const { settingsManager } = require("./settings-manager");
            settingsManager.set("snoozedUntil", -1);
          },
        },
        { type: "separator" },
        {
          label: "Unsnooze",
          click: () => {
            const { settingsManager } = require("./settings-manager");
            settingsManager.set("snoozedUntil", null);
          },
        },
      ],
    },
    {
      label: "Hook System",
      submenu: [
        {
          label: "Install Hooks",
          click: () => {
            const { hookInstaller } = require("./hook-installer");
            const { settingsManager } = require("./settings-manager");
            const port = settingsManager.get("httpPort");
            const success = hookInstaller.install(port);
            settingsManager.set("hookInstalled", success);
          },
        },
        {
          label: "Uninstall Hooks",
          click: () => {
            const { hookInstaller } = require("./hook-installer");
            const { settingsManager } = require("./settings-manager");
            hookInstaller.uninstall();
            settingsManager.set("hookInstalled", false);
          },
        },
      ],
    },
    { type: "separator" },
    {
      label: "Settings",
      click: () => {
        panelWindow.show();
      },
    },
    { type: "separator" },
    {
      label: "Quit Notchy",
      click: () => app.quit(),
    },
  ];

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createFallbackIcon(): Buffer {
  // Create a minimal 16x16 PNG with a circle
  // This is a pre-generated 16x16 purple circle PNG as a Buffer
  const pngHeader = Buffer.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a, // PNG signature
  ]);
  // For simplicity, create a 1x1 purple pixel PNG
  const data = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAJ0lEQVQ4y2N4wMDwn4EIwMSABxClmRhNFBhAX8P+MzAwMFDFAADnhQQB8efnFgAAAABJRU5ErkJggg==",
    "base64",
  );
  return data;
}

export { tray };
