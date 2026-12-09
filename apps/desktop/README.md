# Savalet Desktop (`@savalet/app-desktop`)

Tauri 2 lightweight desktop shell for Savalet (`D027`, `D030`).

## Architecture

1. **Authenticated Loopback Desktop Bridge (`src-tauri/src/bridge.rs`)**: binds exclusively to `127.0.0.1:0` with a per-launch random 32-byte Bearer token (never persisted to disk). Provides:
   - Native OS folder picker (`rfd`);
   - Multi-tab local terminal sessions (`portable-pty` via `src-tauri/src/pty.rs`) with bounded 256 KiB ring buffers and clean process teardown on exit.
2. **Managed Local Sidecar Supervisor (`src-tauri/src/sidecar.rs`)**: spawns `node scripts/start-local.mjs` (`savaletd` + `apps/server`), injects `SAVALET_DESKTOP_HOST=1` + bridge URL/token only into child process memory, waits for `/health`, navigates the WebView2 window to `http://127.0.0.1:8787/`, and tears down the child process tree cleanly on window close.
3. **Security Isolation**: browser-only local sessions and VPS/server deployments never receive desktop bridge credentials, so `harness-dock` and `desktop-verifier` remain physically disabled (`403 DESKTOP_ONLY`) outside the desktop shell.

## Commands

```powershell
# Build frontend assets first
pnpm build:web

# Run desktop Rust tests (PTY, loopback bridge auth, sidecar root locator)
pnpm --filter @savalet/app-desktop test:rust

# Launch Savalet Desktop in dev mode
pnpm --filter @savalet/app-desktop dev

# Build release binary
pnpm --filter @savalet/app-desktop build
```
