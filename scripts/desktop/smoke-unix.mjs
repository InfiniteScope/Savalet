// Run on an isolated CI machine. Exercise the actual system WebView and the
// native resource layout using debug binaries or a disposable copy from an installer.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { artifactDirectory, withTemp } from "../artifacts.mjs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { distribution, extractInstaller } from "./package-unix.mjs";
import { signingOptions } from "./macos-signing.mjs";
import { desktopDataParent } from "../../packages/contracts/src/desktop-paths.ts";

if (process.platform !== "linux" && process.platform !== "darwin") throw Error("Expected macOS or Linux");
const mac = process.platform === "darwin";
const desktop = "apps/desktop/src-tauri";
const { identifier, productName } = JSON.parse(readFileSync(desktop + "/tauri.conf.json", "utf8"));
// macOS aliases /var to /private/var. Tauri intentionally rejects symlinks
// in the executable's path on this platform. Use the real directory at launch.
const root = realpathSync(mkdtempSync(join(artifactDirectory("tests"), "Savalet 体验 ")));
const home = join(root, "home");
const contents = join(root, "Savalet.app", "Contents");
const binary = mac ? join(contents, "MacOS") : join(root, "usr/bin");
const command = join(binary, mac ? productName : "savalet-desktop");
const resources = mac ? join(contents, "Resources") : join(root, "usr/lib", productName);
const runtime = join(resources, "runtime");
const bundledNode = join(runtime, "node");
const env = withTemp({ ...process.env, HOME: home, XDG_DATA_HOME: join(home, "local data") }, root);
for (const key of Object.keys(env)) {
  if (/^(SAVALET_|NODE_OPTIONS|NODE_PATH|GITHUB_|ACTIONS_|TAURI_SIGNING_|APPLE_)/i.test(key)) delete env[key];
}
const data = join(desktopDataParent(process.platform, env, home), identifier);
const settings = join(data, "desktop.json");
mkdirSync(home, { recursive: true });
const smokePackage = process.env.SAVALET_SMOKE_PACKAGE;
if (smokePackage === "true" || smokePackage === "adhoc-beta") {
  const mode = smokePackage === "adhoc-beta" ? "adhoc-beta" : mac ? "local" : "release";
  const { filename, directory } = distribution(process.platform, process.arch, mode);
  assert.equal(extractInstaller(resolve(directory, filename), root, mac && signingOptions(mode)), runtime);
  console.log("Testing the application extracted from " + filename);
} else {
  mkdirSync(binary, { recursive: true });
  copyFileSync(join(desktop, "target/debug/savalet-desktop"), command);
  chmodSync(command, 0o755);
  execFileSync(process.execPath, [
    "scripts/desktop/stage.mjs", runtime, identifier, resolve("target/debug/savaletd"),
  ], { stdio: "inherit" });
}
execFileSync(bundledNode, ["-e", "require('@napi-rs/canvas').createCanvas(2,2).toBuffer('image/png')"],
  { cwd: runtime, env });
console.log("Staged native canvas and both executables.");

// This probe lives only in the disposable copy. The production app is unchanged.
// Only a successful document load, React render, health check and authenticated
// round trip to the native host can leave the expected preferences on disk.
async function probe(directory, checkX11, mac) {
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
    // Simulate an OS-provided File, then exercise the same local extraction and
    // create-only flow as the two user clicks. This profile has no libraries.
    const name = "Lighthouse 灯塔";
    const content = "A note from the desktop companion.";
    const transfer = new DataTransfer();
    transfer.items.add(new File([content], name + ".txt", { type: "text/plain" }));
    document.querySelector(".sv-mini").dispatchEvent(new DragEvent("drop", {
      dataTransfer: transfer, bubbles: true, cancelable: true,
    }));
    await waitFor(() => document.querySelector(".sv-note-paper textarea")?.value.trim() === content);
    const create = await waitFor(() => document.querySelector(".sv-note .sv-mini-feedback button"));
    create.click();
    const save = await waitFor(() => document.querySelector(".sv-note .sv-mini-primary:enabled"));
    if (document.querySelector(".sv-note-paper input")?.value !== name) throw Error("Lost note title");
    save.click();
    const receipt = await waitFor(() => {
      const el = document.querySelector(".sv-note .sv-mini-feedback[role=status]");
      return el?.querySelector("span")?.textContent.includes(name) && el;
    });
    // Both success and retry receipts provide a copy-path button.
    if (!/^(Indexed|已入库) · /.test(receipt.textContent)) throw Error("Scan failed");
    if (!receipt.title.endsWith(name + ".md") || !receipt.querySelector("button.sv-mini-tool[aria-label]")) {
      throw Error("Missing saved note path");
    }
    await mark("capture");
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
  const bar = document.querySelector(".v2-topbar");
  if (mac) {
    if (bar.dataset.tauriDragRegion !== "deep" || bar.querySelector(".v2-win-controls") ||
        bar.querySelector(".v2-brand").getBoundingClientRect().left < 80) throw Error("Invalid macOS title bar");
    // Exercise Tauri's real event delegation and command permissions in WKWebView.
    // Only the mouse events are synthetic. Read the native window state back from the bridge.
    const mouse = (element, type, detail) =>
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail, clientX: 400, clientY: 22 }));
    if (!mouse(bar.querySelector("button svg"), "mousedown", 1)) throw Error("Toolbar click captured as drag");
    const maximized = async () => (await (await fetch(path + "window/state")).json()).maximized;
    const initial = await maximized();
    const title = bar.querySelector(".v2-brand-name");
    for (const expected of [!initial, initial]) {
      mouse(title, "mousedown", 2);
      mouse(title, "mouseup", 2);
      await waitFor(async () => await maximized() === expected);
    }
  } else if (bar.hasAttribute("data-tauri-drag-region") || !bar.querySelector(".v2-win-controls")) {
    throw Error("Missing custom window controls");
  }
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
  if (checkX11) {
    if (!(await shell("preferences", { hotkey: "j" })).hotkey_active) throw Error("No shortcut");
    await mark("shortcut-ready");
    await waitFor(async () => (await shell("status")).expanded);
    await mark("shortcut");
  }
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
// Only send a synthetic system key on the private Xvfb display created by the workflow.
const checkX11 = !mac && process.env.SAVALET_SMOKE_X11 === "1" && process.env.GITHUB_ACTIONS === "true";
appendFileSync(join(runtime, "dist/app.js"),
  "\n;(" + probe.toString() + ")(" + JSON.stringify(directory) + ", " + checkX11 + ", " + mac + ");\n");
// Print only paths from the fixed probe allowlist, never headers or user data.
const trace = join(root, "probe.log");
appendFileSync(join(runtime, "scripts/start-local.mjs"), `
import { channel as smokeChannel } from "node:diagnostics_channel";
import { appendFileSync as smokeLog } from "node:fs";
smokeChannel("http.server.response.finish").subscribe(({ request, response }) => {
  if (["/app.js", "/health", "/api/admin/desktop/shell", "/api/admin/desktop/window/close",
    "/api/admin/plugins/harness-dock", "/api/admin/plugins/desktop-companion", "/api/admin/desktop/pty/sessions",
    "/health?smoke=workbench", "/health?smoke=terminal", "/health?smoke=panel", "/health?smoke=capture",
    "/health?smoke=expanded", "/health?smoke=hidden", "/health?smoke=revealed",
    "/health?smoke=shortcut-ready", "/health?smoke=shortcut",
    "/health?smoke=disabled", "/health?smoke=cancel", "/health?smoke=no-tray"].includes(request.url)) {
    smokeLog(${JSON.stringify(trace)}, request.url + " " + response.statusCode + "\\n");
  }
});
`);
const running = () => execFileSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" })
  .split("\n").filter(line => line.includes(runtime + "/"));
const child = spawn(command, [], { cwd: root, stdio: "inherit", env });
const keyCheck = checkX11 && setInterval(() => {
  if (!existsSync(trace) || !readFileSync(trace, "utf8").includes("smoke=shortcut-ready 200")) return;
  clearInterval(keyCheck);
  execFileSync("xdotool", ["key", "--delay", "80", "ctrl+alt+j"]);
}, 250);
const timeout = setTimeout(() => {
  console.error("Timed out.", { profile: existsSync(join(data, "config/savalet.local.yaml")),
    bridge: existsSync(settings), running: running().length });
  if (existsSync(trace)) {
    const calls = readFileSync(trace, "utf8").trim().split("\n");
    console.error("Last successful checkpoints", calls.filter(line => line.startsWith("/health?smoke=")));
    console.error("Last requests", calls.slice(-6));
  }
  child.kill("SIGTERM");
}, 90000);
const code = await new Promise((ok, reject) => {
  child.once("error", reject);
  child.once("exit", ok);
}).finally(() => { clearTimeout(timeout); if (keyCheck) clearInterval(keyCheck); });
assert.equal(code, 0);
const preferences = JSON.parse(readFileSync(settings, "utf8"));
assert.equal(preferences.close_mode, "exit");
// Disabling releases the OS registration but keeps the user's last choice.
assert.equal(preferences.hotkey, checkX11 ? "j" : "off");
const stages = readFileSync(trace, "utf8").split("\n").filter(line => line.startsWith("/health?smoke="));
for (const item of ["workbench", "terminal", "panel", "capture", "expanded", "hidden", "revealed", "disabled"]) {
  assert.ok(stages.includes("/health?smoke=" + item + " 200"), item);
}
assert.ok(stages.some(line => /smoke=(cancel|no-tray) 200$/.test(line)));
if (checkX11) assert.ok(stages.includes("/health?smoke=shortcut 200"));
console.log("Verified", stages.join(", "));
assert.ok(existsSync(join(data, ".savalet/data/savalet.sqlite")));
assert.equal(readFileSync(join(data, ".savalet/workspaces/local-notes/Lighthouse 灯塔.md"), "utf8").trim(),
  "A note from the desktop companion.");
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
