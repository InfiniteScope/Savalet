// Run on an isolated CI machine. Exercise the actual system WebView and the
// native resource layout using debug binaries, without producing an installer.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { desktopDataParent } from "../../packages/contracts/src/desktop-paths.ts";

if (process.platform !== "linux" && process.platform !== "darwin") throw Error("Expected macOS or Linux");
const mac = process.platform === "darwin";
const desktop = "apps/desktop/src-tauri";
const { identifier, productName } = JSON.parse(readFileSync(desktop + "/tauri.conf.json", "utf8"));
// macOS aliases /var to /private/var. Tauri intentionally rejects symlinks
// in the executable's path on this platform. Use the real directory at launch.
const root = realpathSync(mkdtempSync(join(tmpdir(), "Savalet 体验 ")));
const home = join(root, "home");
const contents = join(root, "Savalet.app", "Contents");
const binary = mac ? join(contents, "MacOS") : join(root, "usr/bin");
const command = join(binary, mac ? productName : "savalet-desktop");
const resources = mac ? join(contents, "Resources") : join(root, "usr/lib", productName);
const runtime = join(resources, "runtime");
const bundledNode = join(runtime, "node");
const env = { ...process.env, HOME: home, XDG_DATA_HOME: join(home, "local data") };
for (const key of Object.keys(env)) {
  if (/^(SAVALET_|NODE_OPTIONS|NODE_PATH|GITHUB_|ACTIONS_|TAURI_SIGNING_)/i.test(key)) delete env[key];
}
const data = join(desktopDataParent(process.platform, env, home), identifier);
const settings = join(data, "desktop.json");
mkdirSync(home, { recursive: true });
mkdirSync(binary, { recursive: true });
copyFileSync(join(desktop, "target/debug/savalet-desktop"), command);
chmodSync(command, 0o755);
execFileSync(process.execPath, [
  "scripts/desktop/stage.mjs", runtime, identifier, resolve("target/debug/savaletd"),
], { stdio: "inherit" });
execFileSync(bundledNode, ["-e", "require('@napi-rs/canvas').createCanvas(2,2).toBuffer('image/png')"],
  { cwd: runtime, env });
console.log("Staged native canvas and both executables.");

// This probe lives only in the disposable copy. The production app is unchanged.
// Only a successful document load, React render, health check and authenticated
// round trip to the native host can leave the expected preferences on disk.
async function probe(directory) {
  const path = "/api/admin/desktop/";
  const waitFor = async (test) => {
    for (let i = 0; i < 150; i++) {
      const result = await test();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error("UI timed out");
  };
  const send = (url, body, method = "POST") => fetch(url, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const post = (target, body) => send(path + target, body);
  const mark = stage => fetch("/health?smoke=" + stage);
  const shell = async (action, fields = {}) => {
    const result = await post("shell", { action, ...fields });
    if (!result.ok) throw Error("Desktop action failed");
    return result.json();
  };
  const plugin = async (name, enabled) => {
    const result = await send("/api/admin/plugins/" + name, { enabled }, "PATCH");
    if (!result.ok) throw Error("Cannot change plugin");
  };

  if (window.__SAVALET_COMPANION__) {
    const button = await waitFor(() => document.querySelector(".sv-pill"));
    button.click();
    await waitFor(() => document.querySelector(".sv-mini-card:not([hidden]) textarea"));
    await mark("panel");
    // The main view checks this value as proof of a rendered second WebView.
    await shell("preferences", { hotkey: "off" });
    return;
  }
  if (!window.__SAVALET_WEBVIEW__) return;
  await waitFor(() => document.querySelector("#root .v2-stage-panel"));
  const health = await (await fetch("/health")).json();
  if (!health.ipc?.ok || !health.desktop_host) throw Error("No local IPC");
  const blocked = await post("shell", { action: "preferences", hotkey: "off" });
  if (blocked.status !== 403) throw Error("Companion is disabled");
  const start = await shell("status");
  if (start.close_mode !== "ask" || start.companion_enabled || start.hotkey !== "space") throw Error("Dirty fixture");
  await mark("workbench");

  await plugin("harness-dock", true);
  const session = await post("pty/sessions", { cwd: directory, preset: "shell", cols: 80, rows: 24 });
  if (!session.ok) throw Error("No terminal");
  const id = (await session.json()).session.session_id;
  if (!(await post("pty/sessions/" + id + "/resize", { cols: 96, rows: 32 })).ok) throw Error("Resize failed");
  const terminal = await (await fetch(path + "pty/sessions/" + id + "/output?cursor=0")).json();
  if (!terminal.alive || terminal.session_id !== id) throw Error("Terminal exited");
  await plugin("harness-dock", false);
  await plugin("harness-dock", true);
  const { sessions } = await (await fetch(path + "pty/sessions")).json();
  if (sessions.length !== 0) throw Error("Lost terminal cleanup");
  await mark("terminal");

  await plugin("desktop-companion", true);
  await waitFor(async () => {
    const state = await shell("status");
    return state.companion_visible && state.expanded && state.hotkey === "off" && !state.hotkey_active;
  });
  await mark("expanded");
  if ((await shell("hide")).companion_visible) throw Error("Cannot hide panel");
  await mark("hidden");
  const revealed = await shell("reveal");
  if (revealed.expanded || !revealed.companion_visible) throw Error("Cannot show capsule");
  await mark("revealed");
  await plugin("desktop-companion", false);
  const end = await shell("status");
  if (end.companion_enabled || end.companion_visible || end.hotkey_active) throw Error("Lost companion cleanup");
  await mark("disabled");

  if (start.tray_available) {
    await post("window/close");
    const cancel = await waitFor(() => document.querySelector(".sv-close-choice[open] .sv-close-top button"));
    cancel.click();
    await waitFor(async () => !(await shell("status")).asking);
    await mark("cancel");
  } else {
    if ((await post("shell", { action: "preferences", close_mode: "tray" })).ok) throw Error("No tray available");
    await mark("no-tray");
  }
  if ((await shell("preferences", { close_mode: "exit" })).close_mode !== "exit") throw Error("No bridge");
  await post("window/close");
}
const directory = join(root, "Project 空格");
mkdirSync(directory);
appendFileSync(join(runtime, "dist/app.js"), "\n;(" + probe.toString() + ")(" + JSON.stringify(directory) + ");\n");
// Print only paths from the fixed probe allowlist, never headers or user data.
const trace = join(root, "probe.log");
appendFileSync(join(runtime, "scripts/start-local.mjs"), `
import { channel as smokeChannel } from "node:diagnostics_channel";
import { appendFileSync as smokeLog } from "node:fs";
smokeChannel("http.server.response.finish").subscribe(({ request, response }) => {
  if (["/app.js", "/health", "/api/admin/desktop/shell", "/api/admin/desktop/window/close",
    "/api/admin/plugins/harness-dock", "/api/admin/plugins/desktop-companion", "/api/admin/desktop/pty/sessions",
    "/health?smoke=workbench", "/health?smoke=terminal", "/health?smoke=panel",
    "/health?smoke=expanded", "/health?smoke=hidden", "/health?smoke=revealed",
    "/health?smoke=disabled", "/health?smoke=cancel", "/health?smoke=no-tray"].includes(request.url)) {
    smokeLog(${JSON.stringify(trace)}, request.url + " " + response.statusCode + "\\n");
  }
});
`);
const running = () => execFileSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" })
  .split("\n").filter(line => line.includes(runtime + "/"));
const child = spawn(command, [], { cwd: root, stdio: "inherit", env });
const timeout = setTimeout(() => {
  console.error("Timed out.", { profile: existsSync(join(data, "config/savalet.local.yaml")),
    bridge: existsSync(settings), running: running().length });
  if (existsSync(trace)) console.error(readFileSync(trace, "utf8").slice(-750));
  child.kill("SIGTERM");
}, 90000);
const code = await new Promise((ok, reject) => {
  child.once("error", reject);
  child.once("exit", ok);
}).finally(() => clearTimeout(timeout));
assert.equal(code, 0);
const preferences = JSON.parse(readFileSync(settings, "utf8"));
assert.equal(preferences.close_mode, "exit");
assert.equal(preferences.hotkey, "off");
const stages = readFileSync(trace, "utf8").split("\n").filter(line => line.startsWith("/health?smoke="));
for (const item of ["workbench", "terminal", "panel", "expanded", "hidden", "revealed", "disabled"]) {
  assert.ok(stages.includes("/health?smoke=" + item + " 200"), item);
}
assert.ok(stages.some(line => /smoke=(cancel|no-tray) 200$/.test(line)));
console.log("Verified", stages.join(", "));
assert.ok(existsSync(join(data, ".savalet/data/savalet.sqlite")));
for (let i = 0; i < 40 && running().length; i++) await delay(100);
assert.equal(running().length, 0, "orphaned desktop process");
console.log("Native WebView, IPC, preferences, SQLite and clean exit passed.");
execFileSync(join(runtime, "bin/savalet"), ["--help"], { cwd: root, env });
const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
  protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "1" },
} };
const result = execFileSync(bundledNode, [join(runtime, "apps/mcp-server/src/main.mjs")], {
  input: JSON.stringify(init) + "\n", encoding: "utf8", timeout: 10000, cwd: root, env,
});
assert.match(result, /"serverInfo"/);
console.log("Standalone CLI and MCP startup passed.");
