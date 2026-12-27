# Savalet Desktop (`@savalet/app-desktop`)

Tauri 2 lightweight desktop shell for Savalet (`D027`, `D030`).

Choose **Settings → General** to keep the app and current terminal sessions running in the tray when you close the main window. Enable the optional desktop companion in **Plugins** for quick questions and reviewed note capture. To keep retrieval available after quitting the app, [connect the desktop to an independent Rust core](../../docs/core.md). The desktop still owns the Node sidecar and terminal bridge.

### Completion alerts

Turn on **Settings → General → Completion alert** and choose **Send test alert**. This device setting takes effect immediately, including on replies already in progress. The test sends one fixed message even if Savalet has focus.

Windows defaults to **System notification**. When the Savalet shortcut is registered, development builds use the same notification sender as the installed copy. The apps still keep separate settings and data. Without that shortcut a development build uses the tray. Windows accepting a request does not guarantee a visible banner.

If you don't see a banner, choose **Savalet popup** and test again. This option displays one silent reminder at the bottom right of your primary display for about six seconds. It leaves keyboard focus alone. Click the message to return to Savalet or the × to dismiss it. The popup checks whether Windows is accepting interruptions, and does not also send a system notification.

When a reply finishes, the desktop checks whether the originating window has focus, is minimized or is hidden in the tray. Alerts omit conversation names and contents. The main window also marks the tray icon until you return. The companion retains its own unread indicator. Browser tabs use the site's notification permission.

To verify the desktop bridge, run `python apps/web-console/tests/completion-stream.py --channel msedge` from the repository root after building the console. The script uses an isolated service and simulates chat events and the native bridge. The following opt-in Windows tests each show or request one real reminder. Run them in an interactive desktop session. The second requires the installed Start menu shortcut. The last one runs the completion handler with a hidden, isolated WebView2 window.

```powershell
pnpm --filter @savalet/app-desktop test:rust --lib windows_test_notification -- --ignored
pnpm --filter @savalet/app-desktop test:rust --lib windows_installed_notification -- --ignored
pnpm --filter @savalet/app-desktop test:rust --lib windows_visible_popup -- --ignored
pnpm --filter @savalet/app-desktop test:rust --lib windows_background_completion -- --ignored
```

## Architecture

1. **Authenticated Loopback Desktop Bridge (`src-tauri/src/bridge.rs`)**: binds exclusively to `127.0.0.1:0` with a per-launch random 32-byte Bearer token (never persisted to disk). Provides:
   - Native OS folder picker (`rfd`).
   - Close preferences, tray actions and the optional compact companion window with its global shortcut. See the [desktop contract](../../docs/init/interface-contracts.md#桌面托盘和悬浮窗).
   - Multi-tab local terminal sessions (`portable-pty` via `src-tauri/src/pty.rs`) with bounded 256 KiB ring buffers. The WebUI loads xterm.js on demand with Unicode grapheme support and WebGL rendering where available. The chat tab stays pinned. Closing a live terminal requires confirmation.
2. **Managed Local Sidecar Supervisor (`src-tauri/src/sidecar.rs`)**. Starts `node scripts/start-local.mjs` and passes desktop bridge credentials in the child process environment. On Windows, if the system denies a default loopback port, the launcher uses an OS-assigned loopback port. The shell checks `/health` on the reported workbench port, displays startup errors in the splash window, and stops its child process tree on exit.
3. **Desktop access**. The server checks that requests come from the local owner in the desktop shell. Browser-only sessions and remote deployments cannot activate `desktop-companion`, `harness-dock` or `desktop-verifier`.

## Terminal transport

An owner on the local desktop can upgrade `/api/admin/desktop/pty/sessions/{id}/stream?cursor=N` to a same-origin WebSocket. Node validates the origin, session path, owner and plugin state, then opens a separate authenticated connection to the native bridge. Disabling the plugin closes the streams and ends the sessions.

The host sends `{text, cursor, replay, dropped, alive, exit_code}` on output or exit. The client acknowledges each live frame after parsing with `{type: "ack", cursor}`. Input (up to 8192 UTF-8 bytes per message) and resize commands can still pass while an acknowledgement is pending. A reconnect resumes from the last queued output cursor. Keystrokes are never resent. The browser suppresses terminal replies while replaying history.

## Commands

See [Windows installation and updates](../../docs/windows-release.md) for the self-contained installer, release signing and update channel. See [desktop platforms](../../docs/desktop-platforms.md) for macOS and Linux setup, verification and distribution status. The development commands below use the source checkout.

The desktop `dev` command incrementally builds the local `savaletd` before starting Tauri. It runs the executable reported by Cargo in the separate `desktop-engine` build directory, even if the main workspace has an older binary with a newer timestamp. A desktop attached to an independent core continues using that core.

In Settings → About, Windows development builds can check the beta channel, download an update and save the verified installer to a folder you choose. Only an installed build can run an update in place. macOS and Linux check the platform catalog and offer manual downloads. Update preferences are separate for development and installed builds.

```powershell
# Run desktop Rust tests (PTY, loopback bridge auth, sidecar root locator)
pnpm --filter @savalet/app-desktop test:rust

# Build the web console and start the desktop using the checkout's data folder
pnpm --filter @savalet/app-desktop dev

# Build release binary
pnpm build:web
pnpm --filter @savalet/app-desktop build
```

The desktop scripts default to `artifacts/build/native/desktop` for Tauri and `artifacts/build/native/desktop-engine` for the development daemon. Both paths are relative to the repository. Development commands respect an explicit `CARGO_TARGET_DIR`. Test scratch directories under `artifacts/tests/` are removed after each run.

On Windows an executable can inherit a low integrity label from its build folder. This can interfere with workspace writes and notifications. Use a normal user terminal and a regular integrity directory for native builds. When clearing cached builds, keep the `native` directory itself if it has been prepared for this purpose. Update shortcuts pointing at older executables.

### Packaged Node runtime

The [staging script](../../scripts/desktop/stage.mjs) builds the launcher, history worker, CLI and MCP server together for Node 24. The CLI loads `run`, `status` and `tui` without loading the workbench server, offline CLI or plugins. It loads the terminal UI only for `tui`. The offline CLI stays under `apps/cli/src/` so its fallback data root keeps the same depth. Staged helpers use the desktop data directory by default and respect explicit `SAVALET_HOME` or `SAVALET_CONFIG` values.

Ship the entire fresh `runtime/` directory for each build. The hashed ES modules in `scripts/` are shared with the CLI and MCP entry points. Keep them alongside the worker scripts so that `import.meta.url` also locates the extraction executable and `../dist/`. Keep the license inventory from all bundled inputs, including modules loaded on demand.

After installing workspace dependencies and the desktop build tools, check the actual import graph from the repository root. This runs in memory without building an installer.

```sh
node --test --test-name-pattern "desktop Node bundles" scripts/desktop/platform.test.mjs
```
