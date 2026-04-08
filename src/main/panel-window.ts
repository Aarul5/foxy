import { BrowserWindow, screen } from "electron";
import * as path from "path";

const COLLAPSED_HEIGHT = 44;
const EXPANDED_HEIGHT = 500;
const PANEL_WIDTH = 700;

export class PanelWindow {
  private window: BrowserWindow | null = null;
  private isExpanded = true;
  private savedHeight = EXPANDED_HEIGHT;
  private isPinned = false;
  private autoHideTimer: ReturnType<typeof setTimeout> | null = null;

  create(): BrowserWindow {
    const { workArea } = screen.getPrimaryDisplay();

    this.window = new BrowserWindow({
      width: PANEL_WIDTH,
      height: EXPANDED_HEIGHT,
      minWidth: 480,
      minHeight: 300,
      x: Math.round(workArea.x + (workArea.width - PANEL_WIDTH) / 2),
      y: workArea.y + 40,
      frame: false,
      transparent: false,
      backgroundColor: "#1a1a2e",
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, "..", "..", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });

    this.window.on("blur", () => {
      if (!this.isPinned && this.window?.isVisible()) {
        this.startAutoHide();
      }
    });

    this.window.on("focus", () => {
      this.cancelAutoHide();
    });

    this.window.on("closed", () => {
      this.window = null;
    });

    return this.window;
  }

  getWindow(): BrowserWindow | null {
    return this.window;
  }

  show(): void {
    if (!this.window) return;
    this.window.show();
    this.window.focus();
  }

  hide(): void {
    this.window?.hide();
  }

  toggle(): void {
    if (this.window?.isVisible()) {
      this.hide();
    } else {
      this.show();
    }
  }

  toggleExpand(): void {
    if (!this.window) return;

    if (this.isExpanded) {
      this.savedHeight = this.window.getSize()[1];
      this.window.setSize(this.window.getSize()[0], COLLAPSED_HEIGHT);
      this.window.setResizable(false);
    } else {
      this.window.setSize(
        this.window.getSize()[0],
        this.savedHeight || EXPANDED_HEIGHT,
      );
      this.window.setResizable(true);
    }
    this.isExpanded = !this.isExpanded;
  }

  setPinned(pinned: boolean): void {
    this.isPinned = pinned;
    if (pinned) this.cancelAutoHide();
  }

  positionBelowNotch(notchBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): void {
    if (!this.window) return;
    const [w] = this.window.getSize();
    this.window.setPosition(
      Math.round(notchBounds.x + (notchBounds.width - w) / 2),
      notchBounds.y + notchBounds.height + 4,
    );
  }

  private startAutoHide(delay = 2000): void {
    this.cancelAutoHide();
    this.autoHideTimer = setTimeout(() => {
      if (!this.isPinned) this.hide();
    }, delay);
  }

  private cancelAutoHide(): void {
    if (this.autoHideTimer) {
      clearTimeout(this.autoHideTimer);
      this.autoHideTimer = null;
    }
  }
}

export const panelWindow = new PanelWindow();
