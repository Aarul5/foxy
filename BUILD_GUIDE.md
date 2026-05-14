# Foxy — Build Guide

## Prerequisites

- **Node.js** (v18+)
- **npm** (comes with Node.js)
- Dependencies installed: `npm install`

## Steps to Build a New Version

### 1. Update Version Number

In `package.json`, update the `"version"` field:

```json
"version": "X.Y.Z"
```

### 2. Build the App

Compile TypeScript and bundle the renderer:

```bash
npm run build
```

This runs the following in order:
- `build:main` — Compiles the Electron main process
- `build:preload` — Compiles the preload script
- `build:mascot` — Bundles the mascot/notch renderer (Vite)
- `build:panel` — Bundles the usage panel (Vite)

### 3. Package the Portable Exe

```bash
npx electron-builder --win --config electron-builder.yml
```

### 4. Find the Output

The portable exe will be at:

```
release/Foxy-Portable-X.Y.Z.exe
```

## Quick One-Liner

```bash
npm run build && npx electron-builder --win --config electron-builder.yml
```

## Configuration Files

| File                    | Purpose                                      |
| ----------------------- | -------------------------------------------- |
| `package.json`          | Version, dependencies, build scripts         |
| `electron-builder.yml`  | Packaging config (icon, output name, target)  |
| `build/icon.ico`        | App icon (fox icon)                          |
| `tsconfig.main.json`    | TypeScript config for main process           |
| `tsconfig.preload.json` | TypeScript config for preload script         |
| `vite.notch.config.ts`  | Vite config for mascot renderer              |
| `vite.panel.config.ts`  | Vite config for usage panel                  |

## Notes

- The exe is **portable** — no installation needed, just share the file.
- Code signing is currently skipped. Windows may show a SmartScreen warning on first launch.
- If native dependencies (e.g., `node-pty`) cause issues, run `npm run rebuild`.
