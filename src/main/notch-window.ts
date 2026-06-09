import { BrowserWindow, screen, ipcMain, app } from "electron";
import * as path from "path";
import { IPC } from "../shared/ipc-channels";
import { settingsManager } from "./settings-manager";
import { audit } from "./audit-logger";

let isQuitting = false;
app.on("before-quit", () => {
  isQuitting = true;
});

// Extra height for expanded bubble (full tool input view)
const BUBBLE_EXPANDED_EXTRA_HEIGHT: Record<string, number> = {
  XXS: 480,
  XS: 520,
  S: 560,
  M: 600,
  L: 640,
  XL: 680,
};

// Base expanded widths (short content). Wider tiers are picked dynamically
// by expandedWidthForContent() based on the actual tool-input length.
const BUBBLE_EXPANDED_WIDTH: Record<string, number> = {
  XXS: 420,
  XS: 480,
  S: 540,
  M: 620,
  L: 680,
  XL: 740,
};

// Returns a wider bubble width when content is long enough to warrant it.
// Each tier adds ~120 px so multi-line commands don't wrap to 4-char columns.
function expandedWidthForContent(
  sizeKey: string,
  contentLength: number,
): number {
  const base = BUBBLE_EXPANDED_WIDTH[sizeKey] ?? BUBBLE_EXPANDED_WIDTH.M;
  if (contentLength < 200) return base;
  if (contentLength < 500) return base + 120;
  if (contentLength < 1000) return base + 240;
  return base + 360;
}

// Base mascot sizes (without bubble)
const BASE_SIZES: Record<string, { width: number; height: number }> = {
  XXS: { width: 70, height: 105 },
  XS: { width: 100, height: 150 },
  S: { width: 150, height: 220 },
  M: { width: 220, height: 320 },
  L: { width: 300, height: 420 },
  XL: { width: 380, height: 520 },
};

// Extra height added when speech bubble is visible
const BUBBLE_EXTRA_HEIGHT: Record<string, number> = {
  XXS: 170,
  XS: 185,
  S: 170,
  M: 190,
  L: 200,
  XL: 210,
};

// Bubble width scales with overlay size
const BUBBLE_WIDTH: Record<string, number> = {
  XXS: 100,
  XS: 120,
  S: 160,
  M: 200,
  L: 240,
  XL: 280,
};

export class NotchWindow {
  private window: BrowserWindow | null = null;
  private onClickCallback: (() => void) | null = null;
  private positionSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private ipcRegistered = false;
  private currentSizeKey = "M";
  private hasBubble = false;
  private isExpanded = false;
  private lastLoadUrl = "";
  private bubbleDebounce: ReturnType<typeof setTimeout> | null = null;
  private isRecreating = false;

  /**
   * The "anchor" position — always the bottom-left of the mascot area
   * (not the top-left of the window). This stays stable regardless of
   * whether the bubble is showing or not.
   */
  private anchorPos: { x: number; y: number } | null = null;

  /**
   * Pre-expand anchor — saved when the bubble expands and the mascot is
   * temporarily moved toward screen center so the upward-growing bubble
   * stays on-screen. Restored when the bubble collapses.
   */
  private preExpandAnchorPos: { x: number; y: number } | null = null;
  private expandedContentLength: number = 0;

  create(hidden = false): BrowserWindow {
    this.currentSizeKey = settingsManager.get("overlaySize") || "M";
    const base = BASE_SIZES[this.currentSizeKey] || BASE_SIZES.M;
    const { width, height } = this.getEffectiveSize();

    // Load anchor from settings if we don't have one yet
    if (!this.anchorPos) {
      const savedPos = settingsManager.get("mascotPosition");
      if (savedPos?.x != null && savedPos?.y != null) {
        this.anchorPos = { x: savedPos.x, y: savedPos.y };
      } else {
        // Default: bottom-right corner of the PRIMARY display.
        // The x formula in create() shifts the window left by extraW/2 when
        // the bubble is wider than the mascot, so the mascot always stays put.
        const primary = screen.getPrimaryDisplay();
        const pwa = primary.workArea;
        this.anchorPos = {
          x: pwa.x + pwa.width - base.width - 20,
          y: pwa.y + pwa.height - base.height - 20,
        };
      }
    }

    // Resolve the display the mascot is CURRENTLY on (primary, secondary, etc.)
    // using the saved/current anchor point. Previously this always used the
    // primary display, which yanked the mascot back to monitor 1 whenever a
    // permission bubble caused a window recreate on a secondary monitor.
    const display = screen.getDisplayNearestPoint({
      x: this.anchorPos.x,
      y: this.anchorPos.y,
    });
    const workArea = display.workArea;

    audit.window("create() called", {
      sizeKey: this.currentSizeKey,
      baseWidth: base.width,
      baseHeight: base.height,
      effectiveWidth: width,
      effectiveHeight: height,
      hasBubble: this.hasBubble,
      anchorX: this.anchorPos?.x,
      anchorY: this.anchorPos?.y,
      displayId: display.id,
      workArea: `${workArea.x},${workArea.y} ${workArea.width}x${workArea.height}`,
      displayBounds: `${display.bounds.width}x${display.bounds.height}`,
      scaleFactor: display.scaleFactor,
    });

    // Clamp anchor to the resolved display's work area (multi-monitor aware).
    // Anchor stays on whatever monitor the user dragged the mascot to.
    this.anchorPos.x = Math.max(
      workArea.x,
      Math.min(this.anchorPos.x, workArea.x + workArea.width - base.width),
    );
    this.anchorPos.y = Math.max(
      workArea.y,
      Math.min(this.anchorPos.y, workArea.y + workArea.height - base.height),
    );

    // Window top-left: anchor is the mascot's top-left.
    // Extra height goes ABOVE the mascot (bubble grows up).
    // Extra width (bubble wider than mascot) is split equally left/right
    // so the mascot — centered by CSS — stays at the same screen position.
    const extraH = height - base.height;
    const extraW = Math.max(0, width - base.width);
    const x = this.anchorPos.x - Math.round(extraW / 2);
    const y = this.anchorPos.y - extraH;

    audit.window("Creating BrowserWindow", {
      anchorX: this.anchorPos.x,
      anchorY: this.anchorPos.y,
      windowX: x,
      windowY: y,
      windowWidth: width,
      windowHeight: height,
      sizeKey: this.currentSizeKey,
      hasBubble: this.hasBubble,
      extraH,
    });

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
      show: !hidden,
      webPreferences: {
        preload: path.join(__dirname, "..", "..", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        webSecurity: app.isPackaged,
      },
    });

    this.window.setAlwaysOnTop(true, "floating");

    audit.window("BrowserWindow created successfully", {
      id: this.window.id,
      bounds: this.window.getBounds(),
      isVisible: this.window.isVisible(),
      transparent: true,
      alwaysOnTop: true,
    });

    // Prevent close — hide instead, unless app is quitting
    this.window.on("close", (e) => {
      audit.window("Window close event", { isQuitting });
      if (!isQuitting && this.window && !this.window.isDestroyed()) {
        e.preventDefault();
        this.window.hide();
        audit.window("Window hidden (close prevented)");
      }
    });
    this.window.on("closed", () => {
      audit.window("Window closed (destroyed)");
      this.window = null;
    });

    // Update anchor position when user drags the window
    this.window.on("moved", () => {
      this.updateAnchorFromWindow();
      this.debounceSavePosition();
    });

    // Track visibility changes
    this.window.on("show", () => {
      audit.window("Window SHOWN", {
        bounds: this.window?.getBounds(),
        isVisible: this.window?.isVisible(),
      });
    });

    this.window.on("hide", () => {
      audit.window("Window HIDDEN");
    });

    this.window.on("ready-to-show", () => {
      audit.window("Window ready-to-show");
    });

    // Track content loading
    this.window.webContents.on("did-finish-load", () => {
      const url = this.window?.webContents.getURL();
      audit.url("did-finish-load SUCCESS", {
        url,
        windowVisible: this.window?.isVisible(),
        windowBounds: this.window?.getBounds(),
      });
    });

    this.window.webContents.on("did-start-loading", () => {
      audit.url("did-start-loading", {
        url: this.window?.webContents.getURL(),
      });
    });

    this.window.webContents.on("dom-ready", () => {
      audit.url("dom-ready", {
        url: this.window?.webContents.getURL(),
        title: this.window?.webContents.getTitle(),
      });
    });

    this.window.webContents.on(
      "did-fail-load",
      (_e, errorCode, errorDescription, validatedURL) => {
        audit.urlError("did-fail-load", {
          errorCode,
          errorDescription,
          validatedURL,
        });
      },
    );

    this.window.webContents.on("render-process-gone", (_e, details) => {
      audit.log("WINDOW", "ERROR", "Render process gone!", {
        reason: details.reason,
        exitCode: details.exitCode,
      });
    });

    this.window.webContents.on("unresponsive", () => {
      audit.log("WINDOW", "WARN", "WebContents unresponsive");
    });

    this.window.webContents.on("responsive", () => {
      audit.window("WebContents responsive again");
    });

    // IPC: register only once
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
        // Only log non-spammy channels at debug level
        if (channel !== IPC.MASCOT_STATE) {
          audit.ipc(`safeSend → ${channel}`, {
            windowExists: true,
            argsCount: args.length,
          });
        }
      } else {
        audit.log("IPC", "WARN", `safeSend SKIPPED (window gone): ${channel}`, {
          windowNull: !this.window,
          destroyed: this.window?.isDestroyed(),
        });
      }
    } catch (err: any) {
      audit.log("IPC", "ERROR", `safeSend ERROR: ${channel}`, {
        error: err.message,
      });
    }
  }

  updateStatus(status: string): void {
    this.safeSend(IPC.NOTCH_STATUS, status);
  }

  onClick(callback: () => void): void {
    this.onClickCallback = callback;
  }

  show(): void {
    if (this.window && !this.window.isDestroyed()) {
      audit.window("show() called", {
        wasVisible: this.window.isVisible(),
        bounds: this.window.getBounds(),
      });
      this.window.show();
      audit.window("show() completed", {
        isVisible: this.window.isVisible(),
        bounds: this.window.getBounds(),
      });
    } else {
      audit.log("WINDOW", "WARN", "show() called but window is null/destroyed");
    }
  }

  hide(): void {
    audit.window("hide() called");
    this.window?.hide();
  }

  /**
   * Expand window when permission bubble appears, shrink when it disappears.
   * On Windows, transparent windows can't resize — must destroy and recreate.
   *
   * When hiding: if the bubble was expanded (auto or manual), the pre-expand
   * anchor is restored here so the mascot returns to its corner on recreate.
   */
  setBubbleVisible(visible: boolean): void {
    if (visible === this.hasBubble) {
      audit.window("setBubbleVisible NO-OP (same state)", { visible });
      return;
    }
    audit.window("setBubbleVisible CHANGED", {
      from: this.hasBubble,
      to: visible,
    });
    this.hasBubble = visible;

    // When bubble hides, collapse any expanded state and restore the original
    // anchor — prevents the mascot staying at the center after dismissal.
    let useStoredAnchor = false;
    if (!visible && this.isExpanded && this.preExpandAnchorPos) {
      this.anchorPos = this.preExpandAnchorPos;
      this.preExpandAnchorPos = null;
      this.isExpanded = false;
      useStoredAnchor = true;
      audit.window(
        "setBubbleVisible(false) — collapsing expand, restoring anchor",
        {
          anchor: this.anchorPos,
        },
      );
    }

    if (this.bubbleDebounce) clearTimeout(this.bubbleDebounce);
    this.bubbleDebounce = setTimeout(() => {
      this.bubbleDebounce = null;
      audit.window("setBubbleVisible debounce fired → recreating");
      this.recreateWithCurrentState(useStoredAnchor);
    }, 200);
  }

  /** Change overlay size — recreates window */
  resize(sizeKey: string, loadUrl?: string): void {
    audit.window("resize() called", {
      fromSize: this.currentSizeKey,
      toSize: sizeKey,
      loadUrl: loadUrl || "(none)",
    });
    this.currentSizeKey = sizeKey;
    if (loadUrl) this.lastLoadUrl = loadUrl;
    this.recreateWithCurrentState();
  }

  getBubbleWidth(): number {
    return BUBBLE_WIDTH[this.currentSizeKey] || BUBBLE_WIDTH.M;
  }

  getSizeInfo(): {
    sizeKey: string;
    baseWidth: number;
    baseHeight: number;
    bubbleWidth: number;
    hasBubble: boolean;
    isExpanded: boolean;
  } {
    const base = BASE_SIZES[this.currentSizeKey] || BASE_SIZES.M;
    const bubbleWidth = this.isExpanded
      ? expandedWidthForContent(this.currentSizeKey, this.expandedContentLength)
      : BUBBLE_WIDTH[this.currentSizeKey] || BUBBLE_WIDTH.M;
    return {
      sizeKey: this.currentSizeKey,
      baseWidth: base.width,
      baseHeight: base.height,
      bubbleWidth,
      hasBubble: this.hasBubble,
      isExpanded: this.isExpanded,
    };
  }

  /** Expand or collapse the bubble. On Windows, transparent frameless windows
   *  cannot be resized via setBounds — the window must be destroyed and
   *  recreated. Same approach as setBubbleVisible.
   *
   *  On expand: temporarily moves the mascot toward the horizontal center of
   *  its current display, with Y clamped so the upward-growing bubble fits.
   *  On collapse: restores the pre-expand anchor. */
  setBubbleExpanded(expanded: boolean, contentLength = 0): void {
    if (!this.window || this.window.isDestroyed()) return;
    if (this.isExpanded === expanded) return;

    if (expanded) {
      this.expandedContentLength = contentLength;
    } else {
      this.expandedContentLength = 0;
    }

    if (expanded && this.anchorPos) {
      // Refresh anchor from the live window position BEFORE saving it as the
      // pre-expand anchor. This ensures we centre on the screen the mascot is
      // actually on right now, not a potentially-stale stored coordinate
      // (e.g. user dragged to monitor 2 but settings still hold monitor 1).
      this.updateAnchorFromWindow();
      this.preExpandAnchorPos = { ...this.anchorPos };
      const display = screen.getDisplayNearestPoint({
        x: this.anchorPos.x,
        y: this.anchorPos.y,
      });
      const wa = display.workArea;
      const base = BASE_SIZES[this.currentSizeKey] || BASE_SIZES.M;
      const extraH =
        BUBBLE_EXPANDED_EXTRA_HEIGHT[this.currentSizeKey] ||
        BUBBLE_EXPANDED_EXTRA_HEIGHT.M;
      const expandedBubbleW = expandedWidthForContent(
        this.currentSizeKey,
        this.expandedContentLength,
      );

      // Total window dimensions when expanded — must match getEffectiveSize().
      const winW = Math.max(base.width, expandedBubbleW + 20);
      const winH = base.height + extraH;

      // Center the WINDOW on the work area. The mascot is centered inside the
      // window by CSS, so centering the window also visually centers the
      // mascot — but using base.width here would leave the wider window
      // extending off to one side, which is the bug we just hit.
      let winLeft = wa.x + Math.round((wa.width - winW) / 2);
      let winTop = wa.y + Math.round((wa.height - winH) / 2);
      // Clamp so the window stays inside the work area on every edge.
      winLeft = Math.max(wa.x, Math.min(winLeft, wa.x + wa.width - winW));
      winTop = Math.max(wa.y, Math.min(winTop, wa.y + wa.height - winH));

      // Anchor = mascot top-left. Window y = anchor.y - extraH.
      // Window x = anchor.x - extraW/2, so anchor.x = winLeft + extraW/2.
      const extraWExpand = Math.round((winW - base.width) / 2);
      this.anchorPos = { x: winLeft + extraWExpand, y: winTop + extraH };
      audit.window("setBubbleExpanded(true) — centered window", {
        from: this.preExpandAnchorPos,
        anchor: this.anchorPos,
        winSize: { width: winW, height: winH },
        workArea: wa,
      });
    } else if (!expanded && this.preExpandAnchorPos) {
      audit.window("setBubbleExpanded(false) — restoring pre-expand anchor", {
        from: this.anchorPos,
        to: this.preExpandAnchorPos,
      });
      this.anchorPos = this.preExpandAnchorPos;
      this.preExpandAnchorPos = null;
    }

    this.isExpanded = expanded;
    // Cancel any pending setBubbleVisible debounce — this recreate already
    // includes the correct hasBubble state, so the debounce would just cause
    // a redundant second recreate (visible flash) 200 ms later.
    if (this.bubbleDebounce) {
      clearTimeout(this.bubbleDebounce);
      this.bubbleDebounce = null;
    }
    // Pass useStoredAnchor=true so recreate doesn't overwrite the centered/
    // restored anchor we just set by reading the current (stale) window bounds.
    this.recreateWithCurrentState(true);
  }

  setLastLoadUrl(url: string): void {
    this.lastLoadUrl = url;
  }

  private getEffectiveSize(): { width: number; height: number } {
    const base = BASE_SIZES[this.currentSizeKey] || BASE_SIZES.M;
    if (!this.hasBubble) return base;

    const extraH = this.isExpanded
      ? BUBBLE_EXPANDED_EXTRA_HEIGHT[this.currentSizeKey] ||
        BUBBLE_EXPANDED_EXTRA_HEIGHT.M
      : BUBBLE_EXTRA_HEIGHT[this.currentSizeKey] || BUBBLE_EXTRA_HEIGHT.M;
    const bubbleW = this.isExpanded
      ? expandedWidthForContent(this.currentSizeKey, this.expandedContentLength)
      : BUBBLE_WIDTH[this.currentSizeKey] || BUBBLE_WIDTH.M;
    return {
      width: Math.max(base.width, bubbleW + 20),
      height: base.height + extraH,
    };
  }

  /** Derive the anchor (mascot top-left) from the current window position.
   *  Uses getBounds().height (the real OS window size) to compute extraH.
   *  NOTE: On Windows, getSize() can return stale/wrong values for transparent
   *  frameless windows — getBounds() is authoritative. */
  private updateAnchorFromWindow(): void {
    if (!this.window || this.window.isDestroyed()) return;
    const bounds = this.window.getBounds();
    const base = BASE_SIZES[this.currentSizeKey] || BASE_SIZES.M;
    const extraH = Math.max(0, bounds.height - base.height);
    // Recover the mascot's left-edge anchor: if the window was wider than base
    // due to the bubble, it was shifted left by extraW/2 — add that back.
    const extraW = Math.max(0, bounds.width - base.width);
    this.anchorPos = {
      x: bounds.x + Math.round(extraW / 2),
      y: bounds.y + extraH,
    };
    audit.window("updateAnchorFromWindow", {
      boundsY: bounds.y,
      boundsH: bounds.height,
      baseH: base.height,
      extraH,
      anchorY: this.anchorPos.y,
    });
  }

  private async recreateWithCurrentState(
    useStoredAnchor = false,
  ): Promise<void> {
    if (!this.window || this.window.isDestroyed()) {
      audit.log("WINDOW", "WARN", "recreate skipped: window null/destroyed");
      return;
    }
    if (this.isRecreating) {
      audit.log("WINDOW", "WARN", "recreate skipped: already recreating");
      return;
    }
    this.isRecreating = true;

    // Update anchor from current window position before any async work,
    // unless the caller (e.g. setBubbleExpanded) has explicitly set the
    // anchor to a centered/restored position that must not be overwritten.
    if (!useStoredAnchor) {
      this.updateAnchorFromWindow();
    }

    const currentUrl = this.lastLoadUrl || this.window.webContents.getURL();
    const oldBounds = this.window.getBounds();

    // Keep old window visible during the load — remove close interception so
    // it can be destroyed cleanly when we're ready to swap.
    const oldWindow = this.window;
    oldWindow.removeAllListeners("close");

    audit.window("recreateWithCurrentState START (hidden)", {
      currentUrl,
      oldBounds,
      anchorPos: this.anchorPos,
      hasBubble: this.hasBubble,
      sizeKey: this.currentSizeKey,
    });

    // Create new window hidden — old window stays visible while it loads.
    // create() assigns to this.window, so null it first.
    this.window = null;
    const newWin = this.create(true);

    // Load URL and wait until the page is ready.
    //
    // `ready-to-show` is unreliable for transparent frameless windows on
    // Windows — Chromium often never fires it, forcing the 3-second fallback
    // and leaving the old (compact) window visible for 3 full seconds.
    //
    // Instead we use `did-finish-load` (fires reliably after the URL loads)
    // plus a 300 ms buffer so the renderer's async IPC state-fetches complete
    // before the window becomes visible.  Total wait is typically ~350 ms.
    await new Promise<void>((resolve) => {
      let resolved = false;
      const resolveOnce = (reason: string) => {
        if (resolved) return;
        resolved = true;
        audit.window(`recreate: resolving wait (${reason})`);
        resolve();
      };

      // Primary path: did-finish-load + buffer for renderer IPC init.
      newWin.webContents.once("did-finish-load", () => {
        setTimeout(() => resolveOnce("did-finish-load+300ms"), 300);
      });

      // fast path: if ready-to-show fires before the buffer, use it directly
      newWin.once("ready-to-show", () => resolveOnce("ready-to-show"));

      // Safety net — should never be needed now
      const fallback = setTimeout(
        () => resolveOnce("5s-fallback"),
        5000,
      );
      newWin.once("ready-to-show", () => clearTimeout(fallback));

      if (
        currentUrl &&
        (currentUrl.startsWith("http") || currentUrl.startsWith("file"))
      ) {
        audit.url("recreate → loadURL (hidden)", { url: currentUrl });
        newWin
          .loadURL(currentUrl)
          .then(() =>
            audit.url("recreate → loadURL SUCCESS", { url: currentUrl }),
          )
          .catch((err) => {
            audit.urlError("recreate → loadURL FAILED", {
              url: currentUrl,
              error: err.message,
            });
            resolveOnce("loadURL-error");
          });
      } else {
        audit.log("WINDOW", "WARN", "recreate: no valid URL to reload", {
          currentUrl,
        });
        resolveOnce("no-url");
      }
    });

    // Atomic swap: destroy old (still visible), show new (already rendered).
    // removeAllListeners() must come first — the 'closed' handler sets
    // this.window = null, but this.window now points to the new window.
    if (!oldWindow.isDestroyed()) {
      oldWindow.removeAllListeners();
      oldWindow.destroy();
    }
    newWin.show();
    newWin.setAlwaysOnTop(true, "floating");

    this.isRecreating = false;
    audit.window("recreateWithCurrentState DONE", {
      newBounds: newWin.getBounds(),
      isVisible: newWin.isVisible(),
    });
  }

  private debounceSavePosition(): void {
    if (this.positionSaveTimer) clearTimeout(this.positionSaveTimer);
    this.positionSaveTimer = setTimeout(() => {
      if (!this.anchorPos) return;
      // While the bubble is expanded the mascot is temporarily centered;
      // don't persist that position over the user's actual saved one.
      if (this.isExpanded) return;
      settingsManager.set("mascotPosition", {
        x: this.anchorPos.x,
        y: this.anchorPos.y,
      });
    }, 500);
  }
}

export const notchWindow = new NotchWindow();
