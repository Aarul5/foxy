# Foxy

**A personal AI companion for your Windows desktop** — a single floating, animated fox that lives above your taskbar. Foxy started as a real-time mascot for AI coding sessions (permission prompts, usage tracking) and has grown into a **voice-driven personal assistant** that knows your calendar, reaches your work tools, talks back in a natural voice, and greets you when you sit down.

Inspired by [Masko Code](https://masko.ai/claude-code) (macOS), rebuilt as an Electron app for Windows. Foxy is tray-resident with no main window — just a draggable mascot overlay.

> **Two sides, one fox.** _Coding companion_: reacts to Claude Code / Copilot / Codex / Gemini sessions, manages permissions, tracks usage. _Personal agent_: hands-free voice, Outlook calendar, Slack/Notion/Azure DevOps, meeting prep, unlock greetings. Everything runs on your machine — the only cloud call is the Claude brain itself (your subscription CLI).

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

## Personal AI Agent

Beyond the coding companion, Foxy is a hands-free voice assistant grounded in your real data. It is **opt-in** (enable Voice in Settings) and **on-device** for everything except the Claude brain turn.

### Voice assistant

- **Continuous conversation** — enabling Voice starts an engaged, local listening session. Speak naturally; **"Hey Foxy"** and **"Foxy"** are optional address language, not required gates. `Ctrl+Alt+F` re-engages the session after a pause or recovery.
- **Streaming replies** — Foxy starts speaking at the first sentence (~2–4s) instead of waiting for the whole answer; a short spoken ack ("One sec.") fills any longer thinking gap.
- **On-device speech** — [faster-whisper](https://github.com/SYSTRAN/faster-whisper) for speech-to-text and [Kokoro](https://github.com/hexgrad/kokoro) (ONNX) for a natural neural voice, both running locally. Your audio never leaves the machine. Voice and speed are selectable in Settings; browser speech-synthesis is an emergency fallback only.
- **Adaptive model tier** — quick lookups route to Haiku, synthesis/cross-checking to Sonnet, chosen per utterance.

### Conversation mode

- **Barge-in** — speak over a reply with "stop" or a correction. V3 ducks playback, transcribes the overlap, ignores short acknowledgements/backchannels, and cancels only after semantic interruption adjudication.
- **Continuous follow-up** — the microphone remains engaged across turns; VAD plus semantic endpointing submits bounded utterances after you stop speaking. No trigger window or repeated wake phrase is required.
- **Same-day memory** — the conversation id persists across app restarts (scoped to the local day), so "what about the second one?" still resolves after a relaunch.
- **Auto-endpoint** — a recording with no speech cancels itself instead of shipping silence.

### Connectors & calendar

- **Outlook calendar** via Microsoft Graph (your Entra client + tenant id) — synced into a local SQLite store every 30 minutes and answered instantly, offline.
- **Slack, Notion, Azure DevOps** reached read-only through your existing Claude Code MCP connectors (no duplicate auth).
- **Write-safe** — Foxy never sends, creates, or updates anything on its own. A write is proposed as a spoken "[CONFIRM] …?" and only runs after your spoken **yes**.

### Meeting prep

- A scheduler scans for meetings starting soon and offers to prepare a brief.
- On confirmation, the brain researches across Slack/Notion/ADO and produces a grounded briefing — a speakable summary, a markdown artifact, the sources it used, a confidence level, and honest "unknowns".

### Presence

- **Unlock greeting** — the first interaction of the day speaks a brief from local calendar data (_"Morning Arul — 3 meetings today, first at 10."_); later unlocks get a short "Welcome back." (via `powerMonitor`).
- **Start at login** — optional, toggled in Settings.
- A **mic badge** on the mascot shows whenever the engaged continuous microphone is live.

### Yours to steer

- **`FOXY-RULES.md`** (Settings → Voice → _Edit voice rules_) — an editable rules file loaded fresh into **every** brain turn: where to look things up (calendar → Outlook, prep → Slack/Notion/ADO) and how to answer. Changes apply from your next question, no restart, and are never overwritten by updates.
- **Testing tab** — type a command instead of speaking (for public places); the reply shows as text and is optionally voiced. Same brain, same connectors.
- Foxy's brain turns run with your **global Claude Code hooks disabled** so they can't interfere with the persona or leak into spoken replies.

## Tech Stack

- **Electron 33** — desktop framework (hardware acceleration disabled for transparent video)
- **React 18** — mascot overlay + usage panel renderers
- **Vite 6** — build tool
- **TypeScript 5.5** — language
- **Node.js `http`** — hook event server (no Express, no external server deps)

Voice / agent stack:

- **Claude Code CLI** — the brain, spawned per turn (`claude -p`, subscription auth) with a Foxy MCP tool server + your connectors; streamed via `stream-json`
- **Kokoro** (`kokoro-js`, ONNX via `onnxruntime-node`) — in-process neural text-to-speech, bundled fp32 model, fully offline
- **faster-whisper** — on-device speech-to-text in a persistent Python worker
- **better-sqlite3** — local calendar / contacts / prep store
- **Microsoft Graph** — Outlook calendar sync (device-code / PKCE, token in the OS keychain)

> The coding-companion core has **no runtime npm dependencies**. The personal-agent layer adds the voice/DB/ONNX deps above and requires Python (for whisper) plus the bundled Kokoro model. Earlier versions embedded terminals via `xterm.js`/`node-pty`; that, the session switcher, and the git-checkpoint system were removed in the move to a mascot-only UI (see `docs/CHANGELOG.md`).

## Getting Started

```bash
# Install dependencies
npm install

# Development mode (Vite for the mascot renderer + Electron main)
npm run dev

# Production build (main, preload, mascot, panel, voice MCP)
npm run build

# Voice/agent test harnesses
npm run test:voice

# Package as a Windows installer (NSIS)
npm run package
```

> **Personal-agent prerequisites:** Python on PATH with `faster-whisper` installed (on-device STT), and the bundled Kokoro model fetched via `npm run fetch-tts-model`. Connectors: set your Entra client + tenant id in Settings → Connectors for Outlook; Slack/Notion/Azure DevOps are used through your existing Claude Code MCP setup.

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
    interaction/              # Channel-agnostic ask/confirm/present broker
      broker.ts               # Queue + timeout defaults; renders to channels
      foxy-channel.ts         # Renders alerts to the notch bubble
      notification-channel.ts # Renders to the activity feed
    agent/                    # ─── Personal AI agent ───
      runtime.ts              # Scheduler orchestration (calendar sync, prep loop)
      connector-service.ts    # Connector auth/sync, calendar store access
      connectors/calendar/    # Microsoft Graph sync → SQLite
      db/                     # better-sqlite3 schema + migrations
      scheduler/              # Interval/once/daily job engine
      meeting-prep/           # Grounded briefing generation
      greeting/               # Unlock/login greeting (compose + service)
      voice/                  # ─── Voice core ───
        brain.ts              # claude -p spawner (stream + batch, session resume)
        claude-exec.ts        # Resolve claude.exe, spawn without a shell
        voice-session.ts      # State machine: route, converse, confirm, follow-up
        speech-pipeline.ts    # Stream deltas → sentence-level Kokoro → chunks
        local-kokoro.ts       # In-process Kokoro TTS (stream + WAV encode)
        stream-parser.ts      # claude stream-json NDJSON parser
        head-gate.ts          # Per-message [tone:]/[CONFIRM] gating
        wake-matcher.ts       # "hey foxy" / "foxy" phrase match + remainder
        wake-route.ts         # Idle vs during-playback command semantics
        rules-file.ts         # Seed + read the editable FOXY-RULES.md
        router.ts / intents.ts# Fast-path intent matchers (stop/yes-no/model)
        foxy-mcp/             # Read-only MCP server (meetings, prep, pending)
        whisper/              # faster-whisper worker + Node bridge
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
  notch-renderer/voice/       # Renderer voice: capture + playback (all on-device)
    recorder.ts               # Mic capture + per-frame RMS
    wake-listener.ts          # Always-on gated wake capture (opt-in)
    wake-gate.ts              # RMS burst → snapshot gate (pure)
    endpoint.ts               # Silence auto-endpoint + no-speech cancel (pure)
    controller.ts             # Renderer state machine (record/think/speak)
    chunk-queue.ts            # Ordered streamed-chunk playback (pure)
    tts.ts                    # Audio-element queue player + speech fallback
  shared/
    types.ts                  # All interfaces and enums
    ipc-channels.ts           # IPC channel constants
  preload.ts                  # Context bridge (window.foxy API)
tests/voice/                  # 17 harnesses (esbuild→CJS, `npm run test:voice`)
```

See `docs/ARCHITECTURE.md` for the deeper design, `docs/CHANGELOG.md` for the change history, and `docs/specs/` for the voice/agent design specs and implementation plans.

## How Hook Integration Works

1. On launch, Foxy starts an HTTP server on `localhost:49152` (scanning upward if busy).
2. It installs hook entries for each enabled CLI integration, pointing at Foxy's sender script (Node `.mjs` or PowerShell `.ps1` for Claude Code).
3. When the CLI fires a hook event, the script POSTs it to Foxy's server.
4. `PermissionRequest` events keep the HTTP connection open until you Allow/Deny — Foxy's response controls the CLI.
5. All other events are fire-and-forget, routed to session tracking, the mascot engine, notifications, and the UI.

The server exposes:

| Method & Route  | Purpose                                                 |
| --------------- | ------------------------------------------------------- |
| `GET /health`   | Health/port probe                                       |
| `POST /hook`    | Receive a hook event (blocking for `PermissionRequest`) |
| `POST /input`   | Set a custom mascot state-machine input                 |
| `POST /install` | Import a mascot config (e.g. from masko.ai)             |
| `POST /model`   | Override the displayed model name                       |

## License

MIT
