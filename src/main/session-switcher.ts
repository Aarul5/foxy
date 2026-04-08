import { BrowserWindow } from "electron";
import { sessionStore } from "./session-store";
import { IPC } from "../shared/ipc-channels";
import { SessionSwitcherEntry } from "../shared/types";

class SessionSwitcher {
  private isOpen = false;
  private lastCtrlPress = 0;
  private selectedIndex = 0;
  private notchWindow: BrowserWindow | null = null;

  setNotchWindow(win: BrowserWindow | null): void {
    this.notchWindow = win;
  }

  // Call this from a keyboard listener when Ctrl is pressed alone
  onCtrlPress(): void {
    const now = Date.now();
    const timeSinceLastPress = now - this.lastCtrlPress;
    this.lastCtrlPress = now;

    // Double-tap detection: two presses within 300ms
    if (timeSinceLastPress < 300 && timeSinceLastPress > 50) {
      this.toggle();
    }
  }

  toggle(): void {
    const sessions = sessionStore.getSessions();
    if (sessions.length < 2) return; // Need at least 2 sessions

    if (this.isOpen) {
      this.close();
    } else {
      this.open();
    }
  }

  open(): void {
    const sessions = sessionStore.getSessions();
    if (sessions.length < 2) return;

    this.isOpen = true;
    this.selectedIndex = 0;

    // Find the currently active session and start on the next one
    const activeId = sessionStore.getActiveSessionId();
    const activeIdx = sessions.findIndex((s) => s.id === activeId);
    if (activeIdx >= 0) {
      this.selectedIndex = (activeIdx + 1) % sessions.length;
    }

    this.sendToNotch(IPC.SESSION_SWITCHER_OPEN, this.getEntries());
  }

  close(): void {
    this.isOpen = false;
    this.sendToNotch(IPC.SESSION_SWITCHER_CLOSE, null);
  }

  selectNext(): void {
    if (!this.isOpen) return;
    const sessions = sessionStore.getSessions();
    this.selectedIndex = (this.selectedIndex + 1) % sessions.length;
    this.sendToNotch(IPC.SESSION_SWITCHER_OPEN, this.getEntries());
  }

  selectPrev(): void {
    if (!this.isOpen) return;
    const sessions = sessionStore.getSessions();
    this.selectedIndex =
      (this.selectedIndex - 1 + sessions.length) % sessions.length;
    this.sendToNotch(IPC.SESSION_SWITCHER_OPEN, this.getEntries());
  }

  confirm(): void {
    if (!this.isOpen) return;
    const sessions = sessionStore.getSessions();
    const selected = sessions[this.selectedIndex];
    if (selected) {
      sessionStore.setActive(selected.id);
    }
    this.close();
  }

  getIsOpen(): boolean {
    return this.isOpen;
  }

  private getEntries(): {
    entries: SessionSwitcherEntry[];
    selectedIndex: number;
  } {
    const sessions = sessionStore.getSessions();
    const activeId = sessionStore.getActiveSessionId();

    const entries: SessionSwitcherEntry[] = sessions.map((s) => ({
      id: s.id,
      projectName: s.projectName,
      status: s.status,
      eventCount: 0, // Will be enhanced when hook events track this
      isActive: s.id === activeId,
    }));

    return { entries, selectedIndex: this.selectedIndex };
  }

  private sendToNotch(channel: string, data: any): void {
    if (this.notchWindow && !this.notchWindow.isDestroyed()) {
      this.notchWindow.webContents.send(channel, data);
    }
  }
}

export const sessionSwitcher = new SessionSwitcher();
