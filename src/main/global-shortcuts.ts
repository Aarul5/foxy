import { globalShortcut } from "electron";
import { panelWindow } from "./panel-window";
import { settingsManager } from "./settings-manager";
import { permissionManager } from "./permission-manager";
import { sessionSwitcher } from "./session-switcher";

let registered = false;
let permissionShortcutsRegistered = false;

export function registerGlobalShortcuts(): void {
  if (registered) return;

  const hotkey = settingsManager.get("globalHotkey");
  const accelerator = hotkeyToAccelerator(hotkey);

  if (accelerator) {
    try {
      globalShortcut.register(accelerator, () => {
        panelWindow.toggle();
      });
      registered = true;
    } catch (err) {
      console.error("Failed to register global shortcut:", err);
    }
  }

  // Register permission shortcuts when permissions are pending
  permissionManager.onChange((queue) => {
    if (queue.length > 0 && !permissionShortcutsRegistered) {
      registerPermissionShortcuts();
    } else if (queue.length === 0 && permissionShortcutsRegistered) {
      unregisterPermissionShortcuts();
    }
  });
}

export function unregisterGlobalShortcuts(): void {
  globalShortcut.unregisterAll();
  registered = false;
  permissionShortcutsRegistered = false;
}

function registerPermissionShortcuts(): void {
  if (permissionShortcutsRegistered) return;

  try {
    // Ctrl+Enter → approve selected permission
    globalShortcut.register("CommandOrControl+Return", () => {
      permissionManager.approveSelected();
    });

    // Ctrl+Escape → deny selected permission
    globalShortcut.register("CommandOrControl+Escape", () => {
      permissionManager.denySelected();
    });

    // Ctrl+L → defer selected permission
    globalShortcut.register("CommandOrControl+L", () => {
      permissionManager.deferSelected();
    });

    // Ctrl+P → expand permission to fullscreen view
    globalShortcut.register("CommandOrControl+P", () => {
      panelWindow.show();
      panelWindow.toggleExpand();
    });

    // Ctrl+1 through Ctrl+9 → select Nth permission
    for (let i = 1; i <= 9; i++) {
      globalShortcut.register(`CommandOrControl+${i}`, () => {
        permissionManager.selectByIndex(i - 1);
      });
    }

    permissionShortcutsRegistered = true;
    console.log("[Shortcuts] Permission shortcuts registered");
  } catch (err) {
    console.error("[Shortcuts] Failed to register permission shortcuts:", err);
  }
}

function unregisterPermissionShortcuts(): void {
  if (!permissionShortcutsRegistered) return;

  try {
    globalShortcut.unregister("CommandOrControl+Return");
    globalShortcut.unregister("CommandOrControl+Escape");
    globalShortcut.unregister("CommandOrControl+L");
    globalShortcut.unregister("CommandOrControl+P");
    for (let i = 1; i <= 9; i++) {
      globalShortcut.unregister(`CommandOrControl+${i}`);
    }
    permissionShortcutsRegistered = false;
    console.log("[Shortcuts] Permission shortcuts unregistered");
  } catch (err) {
    console.error(
      "[Shortcuts] Failed to unregister permission shortcuts:",
      err,
    );
  }
}

function hotkeyToAccelerator(key: string): string | null {
  switch (key) {
    case "`":
      return "CommandOrControl+`";
    case "F12":
      return "F12";
    default:
      return `CommandOrControl+${key}`;
  }
}
