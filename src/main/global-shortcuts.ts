import { globalShortcut } from "electron";
import { notchWindow } from "./notch-window";
import { settingsManager } from "./settings-manager";
import { permissionManager } from "./permission-manager";
import { IPC } from "../shared/ipc-channels";

let registered = false;
let permissionShortcutsRegistered = false;
let voiceShortcutRegistered = false;
let currentVoiceAccelerator: string | null = null;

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

  // Voice push-to-talk hotkey — (de)registered as the setting toggles.
  applyVoiceShortcut();
  settingsManager.onChange(() => applyVoiceShortcut());
}

export function unregisterGlobalShortcuts(): void {
  globalShortcut.unregisterAll();
  registered = false;
  permissionShortcutsRegistered = false;
  voiceShortcutRegistered = false;
  currentVoiceAccelerator = null;
}

function applyVoiceShortcut(): void {
  const enabled = settingsManager.get("voiceEnabled") ?? false;
  const accelerator = enabled
    ? hotkeyToAccelerator(settingsManager.get("voiceHotkey"))
    : null;

  // Drop the previously-registered accelerator if it changed (hotkey edited)
  // or voice was disabled — keyed on the exact accelerator, not just a flag.
  if (currentVoiceAccelerator && currentVoiceAccelerator !== accelerator) {
    try {
      globalShortcut.unregister(currentVoiceAccelerator);
    } catch (err) {
      console.error("[Shortcuts] Failed to unregister voice shortcut:", err);
    }
    currentVoiceAccelerator = null;
    voiceShortcutRegistered = false;
  }

  if (enabled && accelerator && !voiceShortcutRegistered) {
    try {
      globalShortcut.register(accelerator, () =>
        notchWindow.safeSend(IPC.VOICE_TOGGLE, { trigger: "manual" }),
      );
      voiceShortcutRegistered = true;
      currentVoiceAccelerator = accelerator;
    } catch (err) {
      console.error("[Shortcuts] Failed to register voice shortcut:", err);
    }
  }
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

function hotkeyToAccelerator(key: string | undefined): string | null {
  if (!key) return null;
  switch (key) {
    case "`":
      return "CommandOrControl+`";
    case "F12":
      return "F12";
    default:
      return `CommandOrControl+${key}`;
  }
}
