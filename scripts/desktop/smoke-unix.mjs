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
async function probe() {
  if (!window.__SAVALET_WEBVIEW__ || window.__SAVALET_COMPANION__) return;
  for (let i = 0; i < 150 && !document.querySelector("#root textarea, #root nav, #root aside"); i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!document.querySelector("#root textarea, #root nav, #root aside")) throw Error("No workbench");
  const health = await (await fetch("/health")).json();
  if (!health.ipc?.ok || !health.desktop_host) throw Error("No local IPC");
  const path = "/api/admin/desktop/";
  const post = (target, body) => fetch(path + target, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const blocked = await post("shell", { action: "preferences", hotkey: "off" });
  if (blocked.status !== 403) throw Error("Companion is disabled");
  const result = await post("shell", { action: "preferences", close_mode: "exit" });
  if (!result.ok || (await result.json()).close_mode !== "exit") throw Error("No bridge");
  await post("window/close");
}
appendFileSync(join(runtime, "dist/app.js"), "\n;(" + probe.toString() + ")();\n");
// Print only paths from the fixed probe allowlist, never headers or user data.
const trace = join(root, "probe.log");
appendFileSync(join(runtime, "scripts/start-local.mjs"), `
import { channel as smokeChannel } from "node:diagnostics_channel";
import { appendFileSync as smokeLog } from "node:fs";
smokeChannel("http.server.response.finish").subscribe(({ request, response }) => {
  if (["/app.js", "/health", "/api/admin/desktop/shell", "/api/admin/desktop/window/close"].includes(request.url)) {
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
assert.equal(preferences.hotkey, "space");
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
