import { BrowserWindow, screen, ipcMain } from "electron";
import * as path from "path";
import { IPC } from "../shared/ipc-channels";
import { settingsManager } from "./settings-manager";

const MASCOT_WIDTH = 220;
const MASCOT_HEIGHT = 320;

export class NotchWindow {
  private window: BrowserWindow | null = null;
  private onClickCallback: (() => void) | null = null;
  private positionSaveTimer: ReturnType<typeof setTimeout> | null = null;

  create(): BrowserWindow {
    const savedPos = settingsManager.get("mascotPosition");
    const display = screen.getPrimaryDisplay();

    // Default: bottom-right corner
    const defaultX =
      display.workArea.x + display.workArea.width - MASCOT_WIDTH - 20;
    const defaultY =
      display.workArea.y + display.workArea.height - MASCOT_HEIGHT - 20;

    const x = savedPos?.x ?? defaultX;
    const y = savedPos?.y ?? defaultY;

    this.window = new BrowserWindow({
      width: MASCOT_WIDTH,
      height: MASCOT_HEIGHT,
      x,
      y,
      frame: false,
      transparent: false,
      backgroundColor: "#1a1a2e",
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      focusable: true,
      hasShadow: true,
      roundedCorners: true,
      webPreferences: {
        preload: path.join(__dirname, "..", "..", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });

    // Don't steal focus from other apps on click-through areas
    this.window.setAlwaysOnTop(true, "floating");

    this.window.on("closed", () => {
      this.window = null;
    });

    // Persist position when window is moved (debounced)
    this.window.on("moved", () => {
      this.debounceSavePosition();
    });

    // IPC: click from renderer
    ipcMain.on(IPC.NOTCH_CLICK, () => {
      if (this.onClickCallback) this.onClickCallback();
    });

    // IPC: drag move from renderer
    ipcMain.on(IPC.MASCOT_DRAG_MOVE, (_e, deltaX: number, deltaY: number) => {
      if (!this.window || this.window.isDestroyed()) return;
      const [cx, cy] = this.window.getPosition();
      this.window.setPosition(cx + deltaX, cy + deltaY);
    });

    return this.window;
  }

  getWindow(): BrowserWindow | null {
    return this.window;
  }

  safeSend(channel: string, ...args: any[]): void {
    try {
      if (
        this.window &&
        !this.window.isDestroyed() &&
        this.window.webContents &&
        !this.window.webContents.isDestroyed()
      ) {
        this.window.webContents.send(channel, ...args);
      }
    } catch {
      // Swallow EPIPE errors
    }
  }

  updateStatus(status: string): void {
    this.safeSend(IPC.NOTCH_STATUS, status);
  }

  onClick(callback: () => void): void {
    this.onClickCallback = callback;
  }

  show(): void {
    this.window?.show();
  }

  hide(): void {
    this.window?.hide();
  }

  private debounceSavePosition(): void {
    if (this.positionSaveTimer) clearTimeout(this.positionSaveTimer);
    this.positionSaveTimer = setTimeout(() => {
      if (!this.window || this.window.isDestroyed()) return;
      const [x, y] = this.window.getPosition();
      settingsManager.set("mascotPosition", { x, y });
    }, 500);
  }
}

export const notchWindow = new NotchWindow();
