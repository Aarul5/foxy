# Notchy

**Claude Code companion for Windows** — a floating notch overlay + panel with animated mascot, permission management, notifications, and terminal integration.

Inspired by [Masko Code](https://masko.ai/claude-code) (macOS), rebuilt as an Electron app for Windows.

## Features

### Hook Integration
- HTTP server (port 49152-49161) receives real-time events from Claude Code CLI
- Auto-installs hook scripts into `~/.claude/settings.json`
- PowerShell sender script for Windows compatibility
- Supports 18+ event types (SessionStart, PreToolUse, PermissionRequest, etc.)

### Permission Management
- Approve / Deny / Defer permission requests from Claude Code
- FIFO queue with keyboard shortcuts: `Ctrl+Enter` (approve), `Ctrl+Esc` (deny), `Ctrl+L` (defer)
- `Ctrl+1-9` to select specific permissions, `Ctrl+P` to expand fullscreen
- AskUserQuestion parsing with options and multiselect
- Permission suggestions (always-allow rules)
- Approval history persistence

### Notification Dashboard
- Priority-based notifications (high / normal / low) with color-coded activity feed
- OS native toast notifications for high-priority events
- Mark as read, filter by priority, clear all
- Max 500 notifications with FIFO eviction

### Mascot Animation System
- Finite state machine engine with nodes, edges, and conditions
- System inputs: `agent::isWorking`, `agent::isIdle`, `agent::isAlert`, `agent::isCompacting`
- Event triggers auto-reset after evaluation
- Node-local inputs: `clicked`, `mouseOver`, `loopCount`, `nodeTime`
- Custom inputs settable via HTTP API (`POST /input`)
- Import custom mascots from masko.ai (`POST /install`)

### Session Switcher
- Double-tap Ctrl to open session switcher overlay
- Arrow keys / Tab navigation, Enter to confirm, Esc to close
- Shows project name, status, and active session indicator

### Terminal Focus
- Jump to the correct terminal window/tab across apps
- VS Code / Cursor terminal tab detection
- Standalone terminal activation via Win32 API

### Additional Features
- Floating notch overlay with status indicator (idle / working / waiting / completed)
- Collapsible panel with xterm.js terminal emulation
- Multiple concurrent terminal sessions with tabs
- Git-based checkpoint system (save/restore project state)
- VS Code project auto-detection
- System tray with context menu and snooze options
- Global hotkey (`Ctrl+\``) to toggle panel
- Sleep prevention when terminals are working

## Tech Stack

- **Electron 33** — Desktop framework
- **React 18** — UI (panel + notch renderers)
- **Vite 6** — Build tool (dual configs for panel and notch)
- **TypeScript 5.5** — Language
- **xterm.js** — Terminal emulation
- **node-pty** — PTY spawning
- **Node.js http** — Hook event server (no Express dependency)

## Getting Started

```bash
# Install dependencies
npm install

# Rebuild native modules for Electron
npm run rebuild

# Development mode (concurrent Vite + Electron)
npm run dev

# Production build
npm run build

# Package as Windows installer (NSIS)
npm run package
```

## Architecture

```
src/
  main/                    # Electron main process
    main.ts                # App lifecycle, module wiring
    http-server.ts         # Hook event HTTP server
    hook-installer.ts      # ~/.claude/settings.json hook management
    permission-manager.ts  # Permission queue with blocking HTTP
    notification-store.ts  # Notification persistence
    mascot-engine.ts       # State machine for mascot animations
    mascot-store.ts        # Mascot config persistence
    session-switcher.ts    # Double-tap Ctrl session switching
    terminal-focus.ts      # Cross-app terminal focus (Win32)
    panel-window.ts        # Panel window management
    notch-window.ts        # Notch overlay window
    terminal-manager.ts    # PTY lifecycle
    session-store.ts       # Session persistence
    settings-manager.ts    # Settings persistence
    ipc-handlers.ts        # All IPC bindings (40+ methods)
    global-shortcuts.ts    # Hotkey registration
    tray.ts                # System tray
  renderer/                # Panel UI (React, port 5173)
    components/
      PanelContent.tsx     # Main layout
      PermissionQueue.tsx  # Permission list
      PermissionCard.tsx   # Permission approval card
      NotificationDashboard.tsx  # Activity feed
      NotificationBell.tsx # Bell icon with badge
      TerminalView.tsx     # xterm.js wrapper
      SettingsDialog.tsx   # Settings UI
  notch-renderer/          # Notch overlay UI (React, port 5174)
    notch.tsx              # Composed overlay
    MascotOverlay.tsx      # Animated mascot
    PermissionToast.tsx    # Compact permission card
    SessionSwitcher.tsx    # Session switching overlay
    SessionFinishedToast.tsx  # Completion toast
  shared/                  # Shared types and IPC channels
    types.ts               # All interfaces and enums
    ipc-channels.ts        # IPC channel constants
  preload.ts               # Context bridge (window.notchy API)
```

## How Hook Integration Works

1. On launch, Notchy starts an HTTP server on `localhost:49152`
2. It installs hook entries into `~/.claude/settings.json` pointing to a PowerShell script
3. When Claude Code fires a hook event, the script POSTs to Notchy's server
4. For `PermissionRequest` events, the HTTP connection stays open until the user approves/denies
5. All other events are fire-and-forget, routed to notifications, mascot engine, and UI

## License

MIT
