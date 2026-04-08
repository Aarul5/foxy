import { BrowserWindow, screen, ipcMain } from "electron";
import * as path from "path";
import { TerminalStatus } from "../shared/types";
import { IPC } from "../shared/ipc-channels";

const NOTCH_WIDTH = 400;
const NOTCH_HEIGHT = 34;
const NOTCH_HOVER_HEIGHT = 360;

export class NotchWindow {
  private window: BrowserWindow | null = null;
  private isHovering = false;
  private mouseTracker: ReturnType<typeof setInterval> | null = null;
  private onClickCallback: (() => void) | null = null;

  create(): BrowserWindow {
    const display = screen.getPrimaryDisplay();
    const x = Math.round(
      display.bounds.x + (display.bounds.width - NOTCH_WIDTH) / 2,
    );
    const y = display.bounds.y;

    this.window = new BrowserWindow({
      width: NOTCH_WIDTH,
      height: NOTCH_HOVER_HEIGHT,
      x,
      y,
      frame: false,
      transparent: false,
      backgroundColor: "#0a0a1a",
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      focusable: false,
      hasShadow: true,
      roundedCorners: true,
      webPreferences: {
        preload: path.join(__dirname, "..", "..", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    // Start as click-through so it doesn't steal focus
    this.window.setIgnoreMouseEvents(true, { forward: true });

    this.window.on("closed", () => {
      this.stopMouseTracking();
      this.window = null;
    });

    // Log when page loads
    this.window.webContents.on("did-finish-load", () => {
      console.log("[Notch] Renderer loaded successfully");
    });

    this.window.webContents.on("did-fail-load", (_e, code, desc) => {
      console.error(`[Notch] Failed to load: ${code} ${desc}`);
    });

    // Listen for click IPC from the notch renderer
    ipcMain.on(IPC.NOTCH_CLICK, () => {
      console.log("[Notch] Click received");
      if (this.onClickCallback) {
        this.onClickCallback();
      }
    });

    this.startMouseTracking();
    return this.window;
  }

  getWindow(): BrowserWindow | null {
    return this.window;
  }

  getBounds(): { x: number; y: number; width: number; height: number } | null {
    return this.window?.getBounds() || null;
  }

  updateStatus(status: TerminalStatus): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC.NOTCH_STATUS, status);
    }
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

  private startMouseTracking(): void {
    this.mouseTracker = setInterval(() => {
      if (!this.window || this.window.isDestroyed()) return;

      const mousePos = screen.getCursorScreenPoint();
      const bounds = this.window.getBounds();

      // Larger hit area for top-of-screen detection
      const hitPadding = 10;
      const isInBounds =
        mousePos.x >= bounds.x - hitPadding &&
        mousePos.x <= bounds.x + bounds.width + hitPadding &&
        mousePos.y >= bounds.y &&
        mousePos.y <= bounds.y + bounds.height + hitPadding;

      if (isInBounds && !this.isHovering) {
        this.isHovering = true;
        // Allow mouse interaction
        this.window.setIgnoreMouseEvents(false);
        this.window.setSize(NOTCH_WIDTH, NOTCH_HOVER_HEIGHT);
        if (!this.window.isDestroyed()) {
          this.window.webContents.send(IPC.NOTCH_HOVER);
        }
        console.log("[Notch] Hover start");
      } else if (!isInBounds && this.isHovering) {
        this.isHovering = false;
        // Back to click-through
        this.window.setIgnoreMouseEvents(true, { forward: true });
        this.window.setSize(NOTCH_WIDTH, NOTCH_HEIGHT);
        if (!this.window.isDestroyed()) {
          this.window.webContents.send(IPC.NOTCH_HOVER_END);
        }
        console.log("[Notch] Hover end");
      }
    }, 30); // ~33fps polling
  }

  private stopMouseTracking(): void {
    if (this.mouseTracker) {
      clearInterval(this.mouseTracker);
      this.mouseTracker = null;
    }
  }
}

export const notchWindow = new NotchWindow();
