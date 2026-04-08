import { BrowserWindow, screen, ipcMain, app } from "electron";
import * as path from "path";
import { IPC } from "../shared/ipc-channels";
import { settingsManager } from "./settings-manager";

const SIZES: Record<string, { width: number; height: number }> = {
  S: { width: 150, height: 220 },
  M: { width: 220, height: 320 },
  L: { width: 300, height: 420 },
  XL: { width: 380, height: 520 },
};

export class NotchWindow {
  private window: BrowserWindow | null = null;
  private onClickCallback: (() => void) | null = null;
  private positionSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private ipcRegistered = false;

  create(): BrowserWindow {
    const savedPos = settingsManager.get("mascotPosition");
    const sizeKey = settingsManager.get("overlaySize") || "M";
    const { width, height } = SIZES[sizeKey] || SIZES.M;
    const display = screen.getPrimaryDisplay();
    const workArea = display.workArea;

    const defaultX = workArea.x + workArea.width - width - 20;
    const defaultY = workArea.y + workArea.height - height - 20;

    let x = defaultX;
    let y = defaultY;
    if (savedPos?.x != null && savedPos?.y != null) {
      const isOnScreen =
        savedPos.x >= workArea.x - width / 2 &&
        savedPos.x <= workArea.x + workArea.width - width / 2 &&
        savedPos.y >= workArea.y - height / 2 &&
        savedPos.y <= workArea.y + workArea.height - height / 2;
      if (isOnScreen) {
        x = savedPos.x;
        y = savedPos.y;
      } else {
        console.log("[NotchWindow] Saved position off-screen, using default");
      }
    }
    console.log(
      `[NotchWindow] Creating window at (${x}, ${y}) size=${sizeKey} (${width}x${height})`,
    );

    this.window = new BrowserWindow({
      width,
      height,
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

    // IPC: register only once (guard against duplicate registration on resize/recreate)
    if (!this.ipcRegistered) {
      this.ipcRegistered = true;
      ipcMain.on(IPC.NOTCH_CLICK, () => {
        if (this.onClickCallback) this.onClickCallback();
      });
      ipcMain.on(IPC.MASCOT_DRAG_MOVE, (_e, deltaX: number, deltaY: number) => {
        if (!this.window || this.window.isDestroyed()) return;
        const [cx, cy] = this.window.getPosition();
        this.window.setPosition(cx + deltaX, cy + deltaY);
      });
    }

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

  /** Recreate window with new size (transparent windows can't resize on Windows) */
  resize(sizeKey: string, loadUrl?: string): void {
    if (!this.window || this.window.isDestroyed()) return;
    const [oldX, oldY] = this.window.getPosition();
    const currentUrl = this.window.webContents.getURL();

    // Save position, destroy old window
    settingsManager.set("mascotPosition", { x: oldX, y: oldY });

    // Remove close prevention so destroy works
    this.window.removeAllListeners("close");
    this.window.destroy();
    this.window = null;

    // Recreate with new size
    const newWin = this.create();
    const url = loadUrl || currentUrl;
    if (url.startsWith("http")) {
      newWin.loadURL(url).catch(() => {});
    } else if (url.startsWith("file")) {
      newWin.loadURL(url).catch(() => {});
    }
    newWin.show();
    console.log(`[NotchWindow] Recreated at size ${sizeKey}`);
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
