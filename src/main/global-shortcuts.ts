import { globalShortcut } from "electron";
import { notchWindow } from "./notch-window";
import { settingsManager } from "./settings-manager";
import { permissionManager } from "./permission-manager";

let registered = false;
let permissionShortcutsRegistered = false;

export function registerGlobalShortcuts(): void {
  if (registered) return;

  const hotkey = settingsManager.get("globalHotkey");
  const accelerator = hotkeyToAccelerator(hotkey);

  if (accelerator) {
    try {
      globalShortcut.register(accelerator, () => {
        // Toggle mascot visibility
        const win = notchWindow.getWindow();
        if (win?.isVisible()) {
          notchWindow.hide();
        } else {
          notchWindow.show();
        }
      });
      registered = true;
    } catch (err) {
      console.error("Failed to register global shortcut:", err);
    }
  }

  // Permission shortcuts when permissions pending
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
    globalShortcut.register("CommandOrControl+Return", () =>
      permissionManager.approveSelected(),
    );
    globalShortcut.register("CommandOrControl+Escape", () =>
      permissionManager.denySelected(),
    );
    globalShortcut.register("CommandOrControl+L", () =>
      permissionManager.deferSelected(),
    );
    for (let i = 1; i <= 9; i++) {
      globalShortcut.register(`CommandOrControl+${i}`, () =>
        permissionManager.selectByIndex(i - 1),
      );
    }
    permissionShortcutsRegistered = true;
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
    for (let i = 1; i <= 9; i++) {
      globalShortcut.unregister(`CommandOrControl+${i}`);
    }
    permissionShortcutsRegistered = false;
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
