import { BrowserWindow, screen, ipcMain, app } from "electron";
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
    const workArea = display.workArea;

    // Default: bottom-right corner
    const defaultX = workArea.x + workArea.width - MASCOT_WIDTH - 20;
    const defaultY = workArea.y + workArea.height - MASCOT_HEIGHT - 20;

    // Validate saved position is on-screen
    let x = defaultX;
    let y = defaultY;
    if (savedPos?.x != null && savedPos?.y != null) {
      const isOnScreen =
        savedPos.x >= workArea.x - MASCOT_WIDTH / 2 &&
        savedPos.x <= workArea.x + workArea.width - MASCOT_WIDTH / 2 &&
        savedPos.y >= workArea.y - MASCOT_HEIGHT / 2 &&
        savedPos.y <= workArea.y + workArea.height - MASCOT_HEIGHT / 2;
      if (isOnScreen) {
        x = savedPos.x;
        y = savedPos.y;
      } else {
        console.log("[NotchWindow] Saved position off-screen, using default");
      }
    }
    console.log(`[NotchWindow] Creating window at (${x}, ${y})`);

    this.window = new BrowserWindow({
      width: MASCOT_WIDTH,
      height: MASCOT_HEIGHT,
      x,
      y,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      focusable: true,
      hasShadow: false,
      roundedCorners: false,
      webPreferences: {
        preload: path.join(__dirname, "..", "..", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        // Allow file:// URLs for cached mascot assets when loading from localhost in dev
        webSecurity: false,
      },
    });

    // Don't steal focus from other apps on click-through areas
    this.window.setAlwaysOnTop(true, "floating");

    // Prevent close — hide instead (keeps tray alive)
    this.window.on("close", (e) => {
      if (this.window && !this.window.isDestroyed()) {
        e.preventDefault();
        this.window.hide();
        console.log("[NotchWindow] Window hidden (close prevented)");
      }
    });
    this.window.on("closed", () => {
      this.window = null;
    });

    // Persist position when window is moved (debounced)
    this.window.on("moved", () => {
      this.debounceSavePosition();
    });

    // Log renderer load events
    this.window.webContents.on("did-finish-load", () => {
      console.log("[NotchWindow] Renderer loaded successfully");
      // Log window bounds for debugging
      if (this.window) {
        const bounds = this.window.getBounds();
        console.log(
          `[NotchWindow] Window bounds: x=${bounds.x} y=${bounds.y} w=${bounds.width} h=${bounds.height}`,
        );
        console.log(`[NotchWindow] Window visible: ${this.window.isVisible()}`);
      }
    });
    this.window.webContents.on(
      "did-fail-load",
      (_e, errorCode, errorDescription, validatedURL) => {
        console.error(
          `[NotchWindow] Load FAILED: ${errorCode} ${errorDescription} url=${validatedURL}`,
        );
      },
    );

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
