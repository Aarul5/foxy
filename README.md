# Foxy

**Your friendly desktop mascot companion for Claude Code** — a single floating, animated mascot that lives on your Windows desktop, reacts in real time to what your AI coding sessions are doing, lets you approve/deny permission requests, and tracks your token usage and cost.

Inspired by [Masko Code](https://masko.ai/claude-code) (macOS), rebuilt as an Electron app for Windows. Foxy is tray-resident with no main window — just a draggable mascot overlay.

> **Supports multiple CLIs:** Claude Code (default), GitHub Copilot CLI, Codex CLI, and Gemini CLI. Each integration is enabled and installed independently from the tray.

## Features

### Floating Mascot Overlay
- Transparent, frameless, always-on-top window — no panel, no terminal embed
- Drag anywhere to reposition; position persists across restarts (with off-screen fallback)
- Six size presets: XXS / XS / S / M / L / XL
- Plays WebM/video animations per mascot state, with a static-image and emoji fallback
- Speech bubble surfaces permission requests inline; optional auto-expand on new alerts
- Optional usage meter + active model name shown alongside the mascot

### Multi-CLI Hook Integration
- Local HTTP server (scans ports `49152`+) receives real-time events from CLI hooks
- Built-in providers: **Claude Code**, **Copilot CLI**, **Codex CLI**, **Gemini CLI**
- Auto-installs hook scripts for enabled integrations; enable/install/uninstall each from the tray
- Claude Code runtime is selectable: **Node.js** (`.mjs`) or **PowerShell** (`.ps1`, no extra deps) — pick PowerShell if Node isn't on your PATH
- Events normalised across CLIs into a common event model

### Mascot Animation State Machine
- Finite state machine: nodes (states) + edges (transitions with conditions)
- System inputs driven by live session state: `isWorking`, `isIdle`, `isAlert`, `isCompacting`, `sessionCount`
- Hook events fire auto-resetting triggers (e.g. `PreToolUse`, `PostToolUse`)
- Node-local inputs: `clicked`, `mouseOver`, `loopCount`, `nodeTime`
- Custom inputs settable via the HTTP API (`POST /input`)
- Transitions across multiple concurrent sessions (Idle ↔ Thinking ↔ Working ↔ Needs Attention)

### Permission Management
- `PermissionRequest` hooks block over HTTP until you decide — Foxy controls Claude Code directly
- Allow / Deny / Defer (send to back of queue) from the speech bubble or tray
- FIFO queue with duplicate detection (by `tool_use_id` and canonical input hash)
- **Auto-approve countdown** — optional, with a selectable delay (10/20/30/40/50s, default 20s)
- Global shortcuts while a request is pending: `Ctrl+Enter` (allow), `Ctrl+Esc` (deny), `Ctrl+L` (defer), `Ctrl+1`–`9` (select Nth)
- Detects when you approved in the CLI's own UI and dismisses the stale Foxy alert

### Usage & Cost Tracking
- `ccusage`-compatible: reads Claude Code's JSONL logs under `~/.claude/projects/`
- 5-hour billing blocks with cost, burn rate, and end-of-block projection
- Usage shown as a percentage of a baseline budget — **auto-calibrated** from history, or pinned to a fixed `$2–$50` per block
- Threshold alerts at 50% / 75% / 90% plus a predictive "you'll hit 90% by…" estimate
- "Worry mode" mascot modifier at ≥90%
- Live incremental polling (faster while a session is active), snooze, and a dedicated **Usage details** panel
- Per-project, per-model, and per-tool breakdowns; cache effectiveness; 14-day timeline

### Notifications
- Priority-based (high / normal / low) with OS-native toasts for high-priority events
- Activity feed (last 10) in the tray with unread count
- Optional notification sounds

### Mascot Library & Import
- 9 mascots bundled: Stitch, Sprouty, Jackson, Neko, Otto, Maya, Gloop, Clippy, Bubbles
- Import from clipboard JSON, from a file, or from [masko.ai](https://masko.ai) over the web (`POST /install`)
- Masko collections supported; remote assets are cached locally in the background

### System Tray
- Aggregate + per-session status
- Activity feed, pending-permission Allow/Deny
- Mascot selection and import
- Integrations (per-CLI enable / install / uninstall, Claude Code runtime)
- Settings grouped into **Appearance** (show mascot, model name, size) and **Behavior** (sounds, auto-approve + delay, auto-expand alerts)
- Usage controls (meter, polling, snooze, baseline)
- Model-name detection from `~/.claude/settings.json` and per session

## Tech Stack

- **Electron 33** — desktop framework (hardware acceleration disabled for transparent video)
- **React 18** — mascot overlay + usage panel renderers
- **Vite 6** — build tool
- **TypeScript 5.5** — language
- **Node.js `http`** — hook event server (no Express, no external server deps)

> Foxy has **no runtime npm dependencies** — everything ships via devDependencies and the bundled assets. Earlier versions embedded terminals via `xterm.js`/`node-pty`; that, the panel window, session switcher, and git-checkpoint system were all removed in the move to a mascot-only UI (see `docs/CHANGELOG.md`).

## Getting Started

```bash
# Install dependencies
npm install

# Development mode (Vite for the mascot renderer + Electron main)
npm run dev

# Production build (main, preload, mascot, panel)
npm run build

# Package as a Windows installer (NSIS)
npm run package
```

## Project Structure

```
src/
  main/                       # Electron main process
    main.ts                   # App lifecycle, module wiring, hook routing
    http-server.ts            # Hook event HTTP server (ports 49152+)
    audit-logger.ts           # Diagnostic audit logging
    notch-window.ts           # Transparent draggable mascot window
    permission-manager.ts     # Permission queue with blocking HTTP resolution
    notification-store.ts     # Notification persistence + priority
    mascot-engine.ts          # State machine for mascot animations
    mascot-store.ts           # Mascot config persistence + import
    masko-importer.ts         # masko.ai format import
    asset-cache.ts            # Background download/cache of mascot assets
    session-store.ts          # Multi-session tracking from hook events
    settings-manager.ts       # Settings persistence
    ipc-handlers.ts           # IPC bindings
    global-shortcuts.ts       # Hotkey + permission shortcut registration
    tray.ts                   # System tray menu
    hooks/                    # Multi-CLI hook integration
      hook-manager.ts         # Registers/installs providers
      hook-provider.ts        # Provider interface
      claude-code-provider.ts # + codex / copilot / gemini providers
      event-normalizer.ts     # Normalise events across CLIs
    usage/                    # ccusage-compatible usage tracking
      usage-store.ts          # Orchestrator: load, poll, project, alert
      jsonl-reader.ts         # Reads ~/.claude/projects JSONL
      block-engine.ts         # 5-hour blocks, burn rate, projection
      aggregator.ts           # Project/model/tool breakdowns
      pricing.ts / pricing-data.json
      threshold-detector.ts   # 50/75/90/predictive alerts
      usage-persistence.ts    # Usage settings persistence
  notch-renderer/             # Mascot overlay UI (React, dev port 5174)
    notch.tsx                 # MascotApp + SpeechBubble
    notch.css
  usage-panel/                # Usage detail panel UI (React)
    panel.tsx
  shared/
    types.ts                  # All interfaces and enums
    ipc-channels.ts           # IPC channel constants
  preload.ts                  # Context bridge (window.foxy API)
```

See `docs/ARCHITECTURE.md` for the deeper design and `docs/CHANGELOG.md` for the change history.

## How Hook Integration Works

1. On launch, Foxy starts an HTTP server on `localhost:49152` (scanning upward if busy).
2. It installs hook entries for each enabled CLI integration, pointing at Foxy's sender script (Node `.mjs` or PowerShell `.ps1` for Claude Code).
3. When the CLI fires a hook event, the script POSTs it to Foxy's server.
4. `PermissionRequest` events keep the HTTP connection open until you Allow/Deny — Foxy's response controls the CLI.
5. All other events are fire-and-forget, routed to session tracking, the mascot engine, notifications, and the UI.

The server exposes:

| Method & Route | Purpose |
| -------------- | ------- |
| `GET /health`  | Health/port probe |
| `POST /hook`   | Receive a hook event (blocking for `PermissionRequest`) |
| `POST /input`  | Set a custom mascot state-machine input |
| `POST /install`| Import a mascot config (e.g. from masko.ai) |
| `POST /model`  | Override the displayed model name |

## License

MIT
