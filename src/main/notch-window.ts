import { BrowserWindow, screen, ipcMain } from "electron";
import * as path from "path";
import { TerminalStatus } from "../shared/types";
import { IPC } from "../shared/ipc-channels";

const NOTCH_WIDTH = 400;
const NOTCH_HEIGHT = 40;
const NOTCH_HOVER_HEIGHT = 400;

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
      webPreferences: {
        preload: path.join(__dirname, "..", "..", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });

    // Start as click-through so it doesn't steal focus
    this.window.setIgnoreMouseEvents(true, { forward: true });

    this.window.on("closed", () => {
      this.stopMouseTracking();
      this.window = null;
    });

    // Listen for click IPC from the notch renderer
    ipcMain.on(IPC.NOTCH_CLICK, () => {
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

  private safeSend(channel: string, ...args: any[]): void {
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
      // Swallow EPIPE and other send errors silently
    }
  }

  private startMouseTracking(): void {
    this.mouseTracker = setInterval(() => {
      if (!this.window || this.window.isDestroyed()) return;

      const mousePos = screen.getCursorScreenPoint();
      const bounds = this.window.getBounds();

      // Hit area: the top portion where the notch pill is
      const hitPadding = 10;
      const hitHeight = NOTCH_HEIGHT + hitPadding;
      const isInBounds =
        mousePos.x >= bounds.x - hitPadding &&
        mousePos.x <= bounds.x + bounds.width + hitPadding &&
        mousePos.y >= bounds.y &&
        mousePos.y <= bounds.y + hitHeight;

      if (isInBounds && !this.isHovering) {
        this.isHovering = true;
        try {
          this.window.setIgnoreMouseEvents(false);
        } catch {
          /* window may be destroyed */
        }
        this.safeSend(IPC.NOTCH_HOVER);
      } else if (!isInBounds && this.isHovering) {
        this.isHovering = false;
        try {
          this.window.setIgnoreMouseEvents(true, { forward: true });
        } catch {
          /* window may be destroyed */
        }
        this.safeSend(IPC.NOTCH_HOVER_END);
      }
    }, 50); // ~20fps polling (was 30ms/33fps, reduced to avoid EPIPE)
  }

  private stopMouseTracking(): void {
    if (this.mouseTracker) {
      clearInterval(this.mouseTracker);
      this.mouseTracker = null;
    }
  }
}

export const notchWindow = new NotchWindow();
