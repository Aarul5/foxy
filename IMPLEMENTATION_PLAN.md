# Foxy: Masko Code Feature Replication Plan

> ## ⚠️ SUPERSEDED — historical document
>
> This is the **original** plan that replicated Masko Code's features into the
> first two-window version of Foxy (panel + notch, embedded terminals,
> checkpoints, session switcher). All 5 phases below _were_ implemented
> (2026-04-08), but the app was **subsequently rewritten** to a single
> mascot-only UI, and gained multi-CLI support and usage/cost tracking that
> this plan never covered.
>
> **Most of the file layout, features, and architecture described below no
> longer match the codebase.** Kept only for historical context.
>
> For the current state, see:
>
> - [`README.md`](README.md) — what Foxy is and does today
> - [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — current design
> - [`docs/CHANGELOG.md`](docs/CHANGELOG.md) — the rewrite and change history

## Context

Foxy is a Windows Electron desktop app that provides a screen notch indicator and floating panel for managing Claude Code terminal sessions. It already has terminal management, session tracking, a notch overlay, system tray, global hotkeys, and VS Code detection.

**Goal:** Replicate all Masko Code features (macOS Swift app) into Foxy's Electron/React/TypeScript codebase. Masko is an animated mascot companion for Claude Code that provides real-time session monitoring, permission management, notifications, and animated mascot overlays via a hook-based integration system.

---

## Phase 1: Hook Integration + HTTP Server (Foundation)

Everything depends on receiving hook events from Claude Code CLI.

### 1.1 Shared Types (`src/shared/types.ts` - modify)

- Add `HookEventType` enum (18 values: SessionStart, SessionEnd, UserPromptSubmit, PreToolUse, PostToolUse, PermissionRequest, Notification, SubagentStart, SubagentStop, TaskCompleted, Stop, ExitPlanMode, AskUserQuestion, PreCompact, PostCompact, ConfigChange, WorktreeCreate, WorktreeRemove)
- Add `HookEvent` interface (type, sessionId, timestamp, data, toolName, toolInput, tool_use_id, terminal_pid, shell_pid, cwd, permission_mode)
- Add `PendingPermission` interface (id, tool_use_id, toolName, toolInput, inputPreview, sessionId, timestamp, canonicalHash, resolveHttp callback, suggestions)
- Add `NotificationItem` interface (id, type, priority, title, body, timestamp, read, color, sessionId, resolution)
- Add `MascotConfig`, `MascotNode`, `MascotEdge` interfaces for state machine
- Extend `AppSettings` with hookInstalled, httpPort, overlaySize, activeMascot, notificationSoundsEnabled, snoozedUntil, permissionRules

### 1.2 IPC Channels (`src/shared/ipc-channels.ts` - modify)

- Hook channels: HOOK_EVENT, HOOK_INSTALL, HOOK_UNINSTALL, HOOK_INSTALL_STATUS
- Permission channels: PERMISSION_LIST, PERMISSION_ACTION, PERMISSION_SELECT, PERMISSION_EXPAND, PERMISSION_CHANGED, PERMISSION_SUGGEST
- Notification channels: NOTIFICATION_LIST, NOTIFICATION_MARK_READ, NOTIFICATION_CLEAR_ALL, NOTIFICATION_CHANGED, NOTIFICATION_UNREAD_COUNT
- Mascot channels: MASCOT_STATE, MASCOT_CONFIG_SET, MASCOT_CONFIG_LIST, MASCOT_INPUT, MASCOT_CLICKED, MASCOT_HOVER
- Session switcher: SESSION_SWITCHER_OPEN, SESSION_SWITCHER_CLOSE, SESSION_SWITCHER_SELECT
- Overlay: OVERLAY_RESIZE, OVERLAY_SNOOZE, OVERLAY_CONTEXT_MENU

### 1.3 HTTP Server (`src/main/http-server.ts` - create)

- Use Node built-in `http` module (no Express dependency)
- Try ports 49152-49161 sequentially with SO_REUSEADDR
- Routes:
  - `GET /health` -> `{ status: 'ok', port, version }`
  - `POST /hook` -> Parse JSON body; for PermissionRequest, keep connection open (store `res` in PendingPermission); for others, 200 OK immediately and emit event
  - `POST /input` -> Set custom mascot state machine input
  - `POST /install` -> Receive mascot config from masko.ai web builder
- EventEmitter for hook event subscribers
- On port change, trigger hook reinstallation

### 1.4 Hook Installer (`src/main/hook-installer.ts` - create)

- Read/write `~/.claude/settings.json` (backup before modification)
- Add hook entries for all 18 event types, each running the PowerShell sender script
- Generate `~/.claude/foxy-hook-sender.ps1` from template
- Methods: install(port), uninstall(), isInstalled(), getStatus()

### 1.5 PowerShell Hook Sender (`assets/hook-sender.ps1` - create)

- Read stdin for full event JSON body
- POST to `http://127.0.0.1:{PORT}/hook` with JSON payload
- Inject `terminal_pid` and `shell_pid` from `$PID` / parent process
- For PermissionRequest: wait for HTTP response (blocking), exit code 0=approved, 2=denied
- Timeout: 120s fail-open (exit 0)

### 1.6 Wire into Main Process (`src/main/main.ts` - modify)

- Import and start httpServer after registerIpcHandlers()
- Auto-install hooks on first launch if claudeIntegration enabled
- Wire hookHttpServer.onEvent() to permission manager, notification store, mascot engine, session store

### 1.7 IPC Handlers (`src/main/ipc-handlers.ts` - modify)

- Add handlers for HOOK_INSTALL, HOOK_UNINSTALL, HOOK_INSTALL_STATUS
- Forward HOOK_EVENT to panel and notch renderers

---

## Phase 2: Permission System

### 2.1 Permission Manager (`src/main/permission-manager.ts` - create)

- Queue of PendingPermission[] (FIFO)
- Duplicate detection by tool_use_id and canonical hash (JSON.stringify(toolInput))
- approve(id) -> resolveHttp(true) -> HTTP 200 `{"decision":{"behavior":"allow"}}` -> remove from queue
- deny(id) -> resolveHttp(false) -> HTTP 200 `{"decision":{"behavior":"deny"}}` -> remove
- defer(id) -> move to bottom of queue, keep connection open
- Tool input preview extraction: Bash->command, Edit/Write/Read->file_path, AskUserQuestion->first question
- AskUserQuestion: parse questions array with options, multiSelect support
- ExitPlanMode: find and read plan file from `~/.claude/plans/`
- Approval history persisted to foxy-approval-history.json
- Permission suggestions: always-allow rules per tool+pattern
- EventEmitter for queue changes

### 2.2 Global Shortcuts for Permissions (`src/main/global-shortcuts.ts` - modify)

- Ctrl+Enter -> approve selected permission
- Ctrl+Escape -> deny selected permission
- Ctrl+L -> defer selected permission
- Ctrl+1 through Ctrl+9 -> select Nth permission
- Ctrl+P -> expand permission to fullscreen view
- Dynamic register/unregister when permission queue changes

### 2.3 Permission UI Components (create)

- `src/renderer/components/PermissionCard.tsx` - Collapsed: tool icon + name + preview + approve/deny buttons. Expanded: full input, suggestions, AskUserQuestion options
- `src/renderer/components/PermissionQueue.tsx` - List of PermissionCards with queue count badge
- `src/notch-renderer/PermissionToast.tsx` - Compact card below notch pill

### 2.4 Panel Integration (`src/renderer/components/PanelContent.tsx` - modify)

- Add PermissionQueue above terminal area
- Show when permissions are pending

### 2.5 Notch Integration (`src/notch-renderer/notch.tsx` - modify)

- Show PermissionToast when permissions pending

### 2.6 Preload Bridge (`src/preload.ts` - modify)

- Add getPermissions(), permissionAction(id, action), selectPermission(index), onPermissionChanged(fn)

---

## Phase 3: Notifications + Session Switcher

### 3.1 Notification Store (`src/main/notification-store.ts` - create)

- Follow session-store.ts pattern (JSON file persistence)
- Max 500 notifications, FIFO eviction
- Priority classification: PermissionRequest=high/orange, SessionStart=low/green, SessionEnd=low/red, TaskCompleted=normal/green, ToolError=normal/red, SubagentStart=low/purple
- OS native notifications via Electron Notification API for high-priority
- add(), markRead(id), markAllRead(), clearAll(), getAll(), getUnreadCount()

### 3.2 Notification UI Components (create)

- `src/renderer/components/NotificationDashboard.tsx` - Color-coded activity feed, filter by priority, relative timestamps, mark as read on click, clear all
- `src/renderer/components/NotificationBell.tsx` - Bell icon with unread badge for panel header

### 3.3 Session Switcher (`src/main/session-switcher.ts` - create)

- Double-tap Ctrl detection (two presses within 300ms)
- Only opens when 2+ sessions exist
- Keyboard navigation: arrows/Tab, Enter to confirm, Esc to close

### 3.4 Session Switcher UI (`src/notch-renderer/SessionSwitcher.tsx` - create)

- Overlay below notch showing active sessions
- Project name, status dot, event count, last tool used per session
- Arrow/Tab highlight navigation, auto-dismiss after 3s inactivity

### 3.5 Session Finished Toast (`src/notch-renderer/SessionFinishedToast.tsx` - create)

- Temporary toast when session ends, auto-dismiss 5s

---

## Phase 4: Mascot Animation System

### 4.1 Mascot State Machine Engine (`src/main/mascot-engine.ts` - create)

- Finite state machine: nodes (states) + edges (transitions with conditions)
- System inputs auto-maintained: agent::isWorking, agent::isIdle, agent::isAlert, agent::isCompacting, agent::sessionCount
- Event triggers (auto-reset): agent::PreToolUse, agent::PostToolUse, etc.
- Node-local inputs (reset on arrival): clicked, mouseOver, loopCount, nodeTime
- Custom inputs settable via POST /input API
- Edge condition evaluator: ==, !=, >, <, >=, <=
- Any-state edges (source="\*") checked every tick, sorted by priority
- Sound playback triggers on transitions
- Tick runs on requestAnimationFrame or setInterval(100ms)

### 4.2 Mascot Store (`src/main/mascot-store.ts` - create)

- Persist configs to foxy-mascots/ directory
- 7 preset mascots bundled in assets/mascots/ (JSON configs + WebM videos)
- listMascots(), getActiveMascot(), setActiveMascot(name), importMascot(config)

### 4.3 Mascot Overlay UI (`src/notch-renderer/MascotOverlay.tsx` - create)

- HTML5 `<video>` playing current node's WebM asset
- Sizes: S(64px), M(96px), L(128px), XL(192px)
- Click -> set clicked input, Hover -> set mouseOver input
- Loop detection -> increment loopCount
- `<audio>` element for edge transition sounds
- Positioned relative to notch pill

### 4.4 Notch Window Resize (`src/main/notch-window.ts` - modify)

- Increase dimensions to accommodate mascot overlay
- Support overlay size presets

---

## Phase 5: Terminal Focus, Enhanced Overlay, Settings Polish

### 5.1 Terminal Focus Manager (`src/main/terminal-focus.ts` - create)

- focusTerminal(sessionId) using terminal_pid/shell_pid from hook events
- VS Code/Cursor: PowerShell to enumerate process trees and activate terminal tab
- Standalone terminals: PowerShell Get-Process + User32::SetForegroundWindow
- Foxy's own terminals: activate panel window + switch tab

### 5.2 Enhanced Overlay (`src/notch-renderer/notch.tsx` - modify)

- Compose from: NotchPill + MascotOverlay + PermissionToast + SessionFinishedToast + SessionSwitcher
- Right-click context menu: Settings, Snooze (15min/1hr/indefinite), Resize, Quit

### 5.3 Settings Enhancements (`src/renderer/components/SettingsDialog.tsx` - modify)

- Hotkey configuration: key input + modifier checkboxes
- Overlay size preset selector (S/M/L/XL)
- Active mascot dropdown
- Notification sounds toggle
- Hook install status + Install/Uninstall buttons
- Permission suggestions list with delete buttons

### 5.4 Tray Menu Enhancements (`src/main/tray.ts` - modify)

- Snooze submenu (15min, 1hr, indefinite, unsnooze)
- Install/Uninstall Hooks toggle
- Notification count indicator

### 5.5 Final Preload & Types Pass

- Ensure all new IPC channels bridged in src/preload.ts
- Ensure all interfaces exported from src/shared/types.ts

---

## File Summary

### New Files (17)

| File                                                | Purpose                                            |
| --------------------------------------------------- | -------------------------------------------------- |
| `src/main/http-server.ts`                           | HTTP server for hook events (port 49152-49161)     |
| `src/main/hook-installer.ts`                        | Install/uninstall hooks in ~/.claude/settings.json |
| `src/main/permission-manager.ts`                    | Permission queue with blocking HTTP resolution     |
| `src/main/notification-store.ts`                    | Notification persistence and priority system       |
| `src/main/mascot-engine.ts`                         | State machine for mascot animations                |
| `src/main/mascot-store.ts`                          | Mascot config persistence                          |
| `src/main/session-switcher.ts`                      | Double-tap Ctrl detection                          |
| `src/main/terminal-focus.ts`                        | Cross-app terminal focus                           |
| `assets/hook-sender.ps1`                            | PowerShell script for Claude Code hooks            |
| `src/renderer/components/PermissionCard.tsx`        | Permission approval UI card                        |
| `src/renderer/components/PermissionQueue.tsx`       | Permission list container                          |
| `src/renderer/components/NotificationDashboard.tsx` | Activity feed UI                                   |
| `src/renderer/components/NotificationBell.tsx`      | Bell icon with unread badge                        |
| `src/notch-renderer/MascotOverlay.tsx`              | Animated mascot video overlay                      |
| `src/notch-renderer/PermissionToast.tsx`            | Compact permission in notch                        |
| `src/notch-renderer/SessionFinishedToast.tsx`       | Completion toast                                   |
| `src/notch-renderer/SessionSwitcher.tsx`            | Session switcher overlay                           |

### Modified Files (11)

| File                                         | Changes                                   |
| -------------------------------------------- | ----------------------------------------- |
| `src/shared/types.ts`                        | All new interfaces + extended AppSettings |
| `src/shared/ipc-channels.ts`                 | 25+ new IPC channel constants             |
| `src/preload.ts`                             | All new bridge methods                    |
| `src/main/main.ts`                           | Wire up new modules at startup            |
| `src/main/ipc-handlers.ts`                   | Register all new IPC handlers             |
| `src/main/global-shortcuts.ts`               | Permission shortcuts + double-tap Ctrl    |
| `src/main/notch-window.ts`                   | Resize for mascot + new events            |
| `src/main/tray.ts`                           | New menu items                            |
| `src/renderer/components/SettingsDialog.tsx` | New settings sections                     |
| `src/renderer/components/PanelContent.tsx`   | Integrate permissions + notifications     |
| `src/notch-renderer/notch.tsx`               | Compose sub-overlays                      |

---

## Dependencies

- No new npm packages needed for HTTP server (Node built-in `http` module)
- No new npm packages needed for crypto hashing (Node built-in `crypto`)
- Evaluate `uiohook-napi` only if Electron's globalShortcut can't do double-tap detection
- Mascot WebM video assets will be bundled or downloaded on first launch

---

## Verification Plan

1. **Phase 1:** Start Foxy -> verify HTTP server responds to `GET http://localhost:49152/health` -> verify hooks installed in `~/.claude/settings.json` -> run Claude Code in a terminal -> verify hook events arrive and display in Foxy console
2. **Phase 2:** Trigger a PermissionRequest from Claude Code -> verify permission card appears in panel and notch -> approve via Ctrl+Enter -> verify Claude Code proceeds -> deny via Ctrl+Escape -> verify Claude Code respects denial
3. **Phase 3:** Verify notifications appear for session start/end/tool events -> verify unread count badge -> verify session switcher opens on double-tap Ctrl with 2+ sessions
4. **Phase 4:** Verify mascot animation plays idle state -> verify it transitions to working when tools execute -> verify click/hover triggers work
5. **Phase 5:** Verify terminal focus jumps to correct VS Code terminal -> verify settings UI reflects all new options -> verify tray menu enhancements
