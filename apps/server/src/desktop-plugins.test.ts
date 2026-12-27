import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { listenHttp } from "@savalet/contracts/listen";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient, type ToolResult } from "@savalet/contracts";
import { VERIFIER_RUN_TOOL } from "@savalet/plugin-desktop-verifier";
import { createDesktopBridgeClient, type DesktopBridgeClient } from "./desktop-bridge.ts";
import { createSavaletServer, normalizeAppConfig, type SavaletServerOptions } from "./index.ts";

const CONFIRM = "/api/admin/verifier/confirm";
const TERMINAL = "/api/admin/desktop/pty/sessions";
const DOWNLOADS = "/api/admin/desktop/downloads";
const WINDOW = "/api/admin/desktop/window";
const WINDOW_ROUTES = [
  ["GET", "state", { maximized: false }],
  ["POST", "minimize", { ok: true }],
  ["POST", "toggle-maximize", { ok: true, maximized: true }],
  ["POST", "close", { ok: true }],
  ["POST", "attention", { ok: true }],
  ["POST", "test-attention", { ok: true, delivery: "sent" }],
  ["POST", "companion-attention", { ok: true, delivery: "sent" }],
] as const;
const PICK_FOLDER = "/api/admin/workspaces/pick-folder";
const PLUGINS = "/api/admin/plugins";
const TOKEN = "desktop-test-owner";
const INSTANCE_ID = "450bfe71-74d3-4de2-9753-5464f38d4465";
const args = { workspace_id: "ws_project", scope: "ws:project", runner: "node", rel_path: "verify.mjs" };

async function start(t: TestContext, options: {
  browser?: boolean;
  failCompanion?: boolean;
  serverMode?: boolean;
  localAuto?: boolean;
  downloadsFetch?: typeof fetch;
  handler?: SavaletServerOptions["handler"];
} = {}) {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "savalet-desktop-plugins-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, "project");
  mkdirSync(root);
  writeFileSync(join(root, args.rel_path), "console.log(1 + 1);\n");
  const env = { SAVALET_OWNER_TOKEN: TOKEN, SAVALET_DESKTOP_INSTANCE_ID: INSTANCE_ID };
  const config = normalizeAppConfig({
    deployment: { mode: options.serverMode ? "server" : "local" },
    storage: { data_dir: join(cwd, "data"), sqlite_path: join(cwd, "data", "savalet.sqlite") },
    local_admin: { enabled: true, allow_loopback_without_token: options.localAuto ?? false },
    workspaces: [{ id: args.workspace_id, name: "Project", path: root, visibility: args.scope }],
  }, env);
  const calls: unknown[] = [];
  let folderState: "ok" | "cancel" | "unavailable" | "error" = "ok";
  const desktop_bridge: DesktopBridgeClient = {
    openPtyStream(id, cursor, _key, client, authorized) {
      calls.push(["stream", id, cursor, authorized()]);
      client.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
    },
    async pickFolder() {
      calls.push("pickFolder");
      if (folderState === "error") throw new Error("native dialog failed");
      if (folderState === "cancel") return { cancelled: true };
      if (folderState === "unavailable") return { cancelled: false, unavailable: true };
      return { cancelled: false, path: root };
    },
    async request(method, path, payload) {
      calls.push([method, path, payload]);
      if (options.failCompanion && path === "/desktop/shell" && payload?.action === "plugin" && payload.enabled) {
        return { status: 409, body: { error: "WINDOW_UNAVAILABLE" } };
      }
      if (method === "DELETE") return { status: 204 };
      if (method === "POST" && path === "/desktop/pty/sessions") return { status: 201, body: { id: "pty_1" } };
      const windowRoute = WINDOW_ROUTES.find(([verb, action]) => verb === method && path === "/desktop/window/" + action);
      if (windowRoute) return { status: 200, body: windowRoute[2] };
      return { status: 200, body: { path } };
    },
  };
  const ipc = createMockSavaletdClient();
  const server = await createSavaletServer({
    config, cwd, env, ipc, config_path: null, knowledge_org_path: join(cwd, "data", "knowledge-org.json"),
    ...(options.browser ? {} : { desktop_bridge }),
    desktop_downloads_fetch_impl: options.downloadsFetch,
    ...(options.handler ? { handler: options.handler } : {}),
    folder_picker: async () => {
      calls.push("fallbackFolder");
      return { cancelled: false, path: cwd };
    },
  });
  t.after(() => server.close());
  const { port } = await server.listen(0, "127.0.0.1");
  const base = "http://127.0.0.1:" + port;
  async function request(method: string, path: string, body?: unknown, auth = true, headers = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(auth ? { Authorization: "Bearer " + TOKEN } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: response.status === 204 ? undefined : await response.json() };
  }
  return {
    base, cwd, root, calls, ipc, server, request,
    setFolderState: (state: typeof folderState) => { folderState = state; },
    toggle: (plugin: string, enabled = true) => request("PATCH", PLUGINS + "/" + plugin, { enabled }),
  };
}

test("only the macOS desktop workbench can connect to the native window protocol", async (t) => {
  for (const options of [{}, { browser: true }, { serverMode: true }]) {
    const { base } = await start(t, options);
    for (const path of ["/", "/app.js"]) {
      const page = await fetch(base + path, { method: "HEAD" });
      assert.equal(page.status, 200);
      const policy = page.headers.get("content-security-policy") ?? "";
      const mac = process.platform === "darwin" && !options.browser && !options.serverMode && path === "/";
      assert.equal(policy.match(/connect-src [^;]+/)?.[0], mac ? "connect-src 'self' ipc://localhost" : "connect-src 'self'");
    }
  }
});

test("desktop verifier proposal survives auto_write and runs only on local owner confirmation", async (t) => {
  const results: ToolResult[] = [];
  const loopNotes: string[][] = [];
  const { root, server, ipc, request, toggle } = await start(t, {
    handler: async (ctx, deps) => {
      loopNotes.push(await deps.agentLoopNotes!(ctx));
      results.push(await deps.tools!.invoke(ctx, { call_id: "verify", tool_name: VERIFIER_RUN_TOOL, arguments: args }));
      return {
        text: "Review the verification.", route: "AGENT_LOOP", evidence_ids: [], content_version: "test", warnings: [],
        usage: { model_calls: 0, model_tier: "none", input_tokens: 0, output_tokens: 0, cached_tokens: 0, latency_ms: 0 },
      };
    },
  });
  assert.equal((await request("GET", "/health")).body.desktop_host, true);
  assert.equal((await request("POST", CONFIRM, args)).body.error, "PLUGIN_DISABLED");
  assert.equal((await toggle("desktop-verifier")).body.plugin.enabled, true);
  const marker = join(root, "ran");
  writeFileSync(join(root, args.rel_path), "import { writeFileSync } from 'node:fs';\n" +
    "writeFileSync('ran', 'confirmed'); console.log(1 + 1);\n");

  let checks = 0;
  const checkPath = ipc.checkPath;
  ipc.checkPath = async (params) => { checks++; return checkPath(params); };
  const response = await request("POST", "/api/chat", { message: "Verify", interaction_mode: "work", permission_mode: "auto_write" });
  assert.equal(response.status, 200);
  assert.equal(results[0]?.status, "pending_approval");
  assert.ok(loopNotes[0]?.some((line) => line.includes("本轮已启用 auto_write")));
  assert.ok(loopNotes[0]?.some((line) => line.includes(VERIFIER_RUN_TOOL)));
  assert.equal(existsSync(marker), false);
  const [approval] = response.body.approvals;
  assert.deepEqual(approval.arguments, args);
  assert.equal(approval.approval_kind, "verifier_run");
  assert.equal(approval.command_preview, "node --no-warnings verify.mjs");
  assert.match(approval.script_preview, /console\.log/);
  assert.equal(approval.script_preview_complete, true);
  assert.equal(hash("sha256", approval.script_preview), approval.expected_sha256);
  assert.equal((await request("POST", CONFIRM, args, false)).status, 403);
  assert.equal((await request("POST", CONFIRM, args, true, { "x-forwarded-proto": "http" })).status, 403);
  assert.equal((await request("POST", CONFIRM, { ...args, runner: "shell" })).status, 400);
  assert.equal(checks, 1);

  const payload = { ...approval.arguments, approval_id: approval.approval_id };
  const [confirmed, concurrent] = (await Promise.all([
    request("POST", CONFIRM, payload), request("POST", CONFIRM, payload),
  ])).sort((a, b) => a.status - b.status);
  assert.ok(concurrent.body.error === "APPROVAL_IN_PROGRESS" || concurrent.status === 200);
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.approval_receipt.status, "success");
  assert.match(confirmed.body.approval_receipt.text, /验证.*通过/);
  assert.deepEqual((await request("POST", CONFIRM, payload)).body, confirmed.body);
  assert.equal((await request("POST", CONFIRM, { ...payload, runner: "other" })).status, 409);
  assert.equal(confirmed.body.status, "success");
  assert.equal(confirmed.body.stdout, "2\n");
  assert.equal(confirmed.body.audit.action, "verifier.run");
  assert.equal(existsSync(marker), true);
  assert.equal(checks, 2);
  assert.equal(server.runtime.audit.snapshot().filter(({ action }) => action === "verifier.run").at(-1)?.allowed, true);
  const source = "// sk-abcdefghijklmnopqrstuv\n" + "// comment\r\n".repeat(39) + "console.log('end');\n";
  writeFileSync(join(root, args.rel_path), source);
  const again = await request("POST", "/api/chat", { message: "Verify again", interaction_mode: "work" });
  const [partial] = again.body.approvals;
  assert.equal(partial.script_preview_complete, false);
  assert.equal(partial.expected_sha256, hash("sha256", source));
  assert.doesNotMatch(partial.script_preview, /sk-abc|console\.log/);
  assert.deepEqual(partial.arguments, args);
  writeFileSync(join(root, args.rel_path), source + "// changed\n");
  const changed = await request("POST", CONFIRM, { ...args, approval_id: partial.approval_id });
  assert.equal(changed.body.error, "TARGET_CHANGED");
  assert.equal(changed.body.approval_receipt.status, "failed");
  assert.equal((await toggle("desktop-verifier", false)).body.plugin.enabled, false);
  assert.equal((await request("POST", CONFIRM, args)).body.error, "PLUGIN_DISABLED");
});

test("terminal directory navigation is desktop-only and scoped to private or picked roots", async t => {
  const route = "/api/admin/desktop/pty/directories";
  const { request, toggle, root, cwd, setFolderState } = await start(t);
  const privateRoot = { workspace_id: args.workspace_id };
  mkdirSync(join(root, "项目 A"));
  mkdirSync(join(root, ".ssh"));
  assert.equal((await request("POST", route, privateRoot)).status, 403);
  await toggle("harness-dock");
  const result = await request("POST", route, privateRoot);
  assert.deepEqual(result.body.folders, ["项目 A"]);
  assert.equal((await request("POST", route, { root: cwd })).status, 403);
  assert.equal((await request("POST", route, { pick: true })).body.root, root);
  assert.equal((await request("POST", route, { root, parts: ["项目 A"] })).body.cwd, join(root, "项目 A"));
  assert.equal((await request("POST", route, { workspace_id: "blog-public" })).status, 403);
  assert.equal((await request("POST", route, privateRoot, false)).status, 403);
  for (const part of [".ssh", "..", "a/b", "x\\y", "C:"]) {
    assert.equal((await request("POST", route, { ...privateRoot, parts: [part] })).status, 400);
  }
  assert.equal((await request("POST", TERMINAL, { cwd: root, preset: "agy" })).status, 201);
  setFolderState("cancel");
  assert.equal((await request("POST", route, { pick: true })).body.cancelled, true);
  const browser = await start(t, { browser: true });
  assert.equal((await browser.request("POST", route, privateRoot)).status, 403);
});

test("personal desktops without a public collection neither advertise nor activate article search", async t => {
  const { request, toggle } = await start(t);
  for (const path of [PLUGINS, "/health"]) {
    const { plugins } = (await request("GET", path)).body;
    assert.ok(plugins.some((p: { id: string }) => p.id === "local-notes"));
    assert.equal(plugins.some((p: { id: string }) => p.id === "blog-public"), false);
  }
  assert.equal((await toggle("blog-public")).body.error, "PLUGIN_NOT_AVAILABLE");
});

test("server deployments keep the public article reader", async t => {
  const { request } = await start(t, { serverMode: true });
  const { plugins } = (await request("GET", PLUGINS)).body;
  assert.ok(plugins.some((p: { id: string }) => p.id === "blog-public"));
});

test("terminal stream upgrades require the same origin, a direct owner and an enabled plugin", async t => {
  const { base, calls, toggle } = await start(t);
  const id = "pty_" + "1".repeat(32);
  const upgrade = (headers = {}, cursor = "42", owner = true) => new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(base + TERMINAL + "/" + id + "/stream?cursor=" + cursor, {
      headers: {
        Origin: base, Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...(owner ? { Authorization: "Bearer " + TOKEN } : {}), ...headers,
      },
    }, res => { res.resume(); resolve(res.statusCode); });
    req.once("error", reject);
    req.end();
  });
  assert.equal(await upgrade(), 403);
  await toggle("harness-dock");
  assert.equal(await upgrade({ Origin: "https://example.org" }), 403);
  assert.equal(await upgrade({ "X-Forwarded-For": "127.0.0.1" }), 403);
  assert.equal(await upgrade({}, "-1"), 403);
  assert.equal(await upgrade({}, "0", false), 403);
  assert.equal(await upgrade(), 204);
  assert.deepEqual(calls, [["stream", id, 42, true]]);
  await toggle("harness-dock", false);
  assert.equal(await upgrade(), 403);
});

test("PTY routes forward validated arguments and are revoked on disable", async (t) => {
  const { cwd, root, calls, request, toggle } = await start(t);
  assert.equal((await request("GET", TERMINAL)).body.error, "PLUGIN_DISABLED");
  const toggled = await toggle("harness-dock");
  assert.equal(toggled.body.plugin.enabled, true);
  assert.deepEqual(toggled.body.plugin.tools, []);
  assert.equal((await request("GET", TERMINAL)).status, 200);
  assert.equal((await request("POST", TERMINAL, { workspace_id: args.workspace_id, preset: "codex" })).status, 201);
  assert.equal((await request("POST", TERMINAL, { cwd: root, preset: "shell" })).status, 201);
  const session = TERMINAL + "/pty_1";
  assert.equal((await request("GET", session + "/output?cursor=15")).body.path, "/desktop/pty/sessions/pty_1/output?cursor=15");
  assert.equal((await request("POST", session + "/input", { data: "value\r" })).status, 200);
  assert.equal((await request("POST", session + "/resize", { cols: 110, rows: 32 })).status, 200);
  assert.equal((await request("DELETE", session)).status, 204);
  const upstream = "/desktop/pty/sessions";
  assert.deepEqual(calls, [
    ["GET", upstream, undefined],
    ["POST", upstream, { cwd: root, preset: "codex" }],
    ["POST", upstream, { cwd: root, preset: "shell" }],
    ["GET", upstream + "/pty_1/output?cursor=15", undefined],
    ["POST", upstream + "/pty_1/input", { data: "value\r" }],
    ["POST", upstream + "/pty_1/resize", { cols: 110, rows: 32 }],
    ["DELETE", upstream + "/pty_1", undefined],
  ]);
  calls.length = 0;
  for (const directory of [parse(root).root, homedir(), join(cwd, ".ssh")]) {
    const response = await request("POST", TERMINAL, { cwd: directory, preset: "shell" });
    assert.equal(response.status, 403);
    assert.equal(response.body.error, "PATH_FORBIDDEN");
  }
  assert.equal((await request("POST", TERMINAL, { cwd: root, preset: "powershell" })).status, 400);
  assert.equal((await request("POST", TERMINAL, { cwd: root, workspace_id: args.workspace_id, preset: "codex" })).status, 400);
  assert.equal((await request("POST", TERMINAL, { workspace_id: "missing", preset: "codex" })).status, 403);
  assert.equal((await request("POST", session + "/input", { data: "x".repeat(8193) })).status, 400);
  assert.equal((await request("POST", session + "/input", { data: 5 })).status, 400);
  assert.equal((await request("POST", session + "/resize", { cols: 110.1, rows: 32 })).status, 400);
  assert.equal((await request("POST", session + "/resize", { cols: 65536, rows: 0 })).status, 400);
  assert.equal((await request("GET", session + "/output?cursor=-1")).status, 400);
  assert.equal((await request("GET", session + "/output?cursor=1&cursor=2")).status, 400);
  assert.equal((await request("GET", TERMINAL + "/%2f/output")).status, 404);
  assert.equal((await request("GET", TERMINAL, undefined, false)).status, 403);
  assert.equal((await request("GET", TERMINAL, undefined, true, { "x-forwarded-for": "127.0.0.1" })).status, 403);
  assert.equal((await toggle("harness-dock", false)).body.plugin.enabled, false);
  // Disabling harness-dock lists active PTY sessions once to tear down stranded children.
  assert.deepEqual(calls, [["GET", "/desktop/pty/sessions", undefined]]);
  calls.length = 0;
  assert.equal((await request("DELETE", session)).body.error, "PLUGIN_DISABLED");
  assert.deepEqual(calls, []);
});

test("desktop-only endpoints and toggles are unavailable in local web and server modes", async (t) => {
  for (const serverMode of [false, true]) {
    await t.test(serverMode ? "server with injected bridge" : "local without bridge", async (subtest) => {
      const { calls, request, toggle } = await start(subtest, { browser: !serverMode, serverMode });
      const health = (await request("GET", "/health")).body;
      assert.equal(health.desktop_host, false);
      assert.equal(health.desktop_instance_id, undefined);
      for (const [method, path, body] of [["GET", TERMINAL], ["POST", CONFIRM, args], ["POST", DOWNLOADS]] as const) {
        const denied = await request(method, path, body);
        assert.equal(denied.status, 403);
        assert.equal(denied.body.error, serverMode ? "ACTION_FORBIDDEN" : "DESKTOP_ONLY");
      }
      for (const [method, action] of WINDOW_ROUTES) {
        const denied = await request(method, WINDOW + "/" + action);
        assert.equal(denied.status, 403);
        assert.equal(denied.body.error, serverMode ? "ACTION_FORBIDDEN" : "DESKTOP_ONLY");
      }
      for (const id of ["desktop-verifier", "harness-dock"]) {
        const denied = await toggle(id);
        assert.equal(denied.status, 403);
        assert.equal(denied.body.error, serverMode ? "LOCAL_ONLY" : "DESKTOP_ONLY");
      }
      assert.deepEqual(calls, []);
    });
  }
});

test("desktop updates require a same-origin POST and never forward download URLs or installer arguments", async (t) => {
  const { base, calls, request } = await start(t, { localAuto: true });
  const path = "/api/admin/desktop/update/";
  assert.equal((await request("POST", path + "install", {}, true, { Origin: "https://example.test" })).status, 403);
  assert.equal((await request("POST", path + "install", {}, true)).status, 403);
  assert.equal((await request("GET", path + "install", undefined, false, { Origin: base })).status, 405);
  assert.equal((await request("POST", path + "other", {}, false, { Origin: base })).status, 404);
  assert.equal((await request("POST", path + "download", { url: "https://example.test" }, false, { Origin: base })).status, 200);
  assert.equal((await request("POST", path + "save", {}, true, { Origin: "https://example.test" })).status, 403);
  assert.equal((await request("POST", path + "save", { path: "untrusted" }, false, { Origin: base })).status, 200);
  assert.deepEqual(calls, [["POST", "/desktop/update/download", undefined], ["POST", "/desktop/update/save", undefined]]);
});

test("desktop download catalog is owner-only and fetches an anonymous fixed index on request", async (t) => {
  const outbound: Parameters<typeof fetch>[] = [];
  const { base, calls, request } = await start(t, {
    downloadsFetch: async (url, init) => {
      outbound.push([url, init]);
      return Response.json({ public: true, releases: outbound.length === 1 ? [] : [
        { version: "0.2.3", preview: true, files: ["Savalet-0.2.3-Linux-arm64.deb"] },
      ] });
    },
  });
  const origin = { Origin: base };
  assert.equal((await request("POST", DOWNLOADS, undefined, false, origin)).status, 403);
  assert.equal((await request("POST", DOWNLOADS)).status, 403);
  assert.equal((await request("POST", DOWNLOADS, undefined, true, { Origin: "https://example.test" })).status, 403);
  assert.equal((await request("POST", DOWNLOADS, undefined, true, { ...origin, "X-Forwarded-For": "127.0.0.1" })).status, 403);
  assert.equal((await request("GET", DOWNLOADS, undefined, true, origin)).status, 405);
  assert.equal((await request("POST", DOWNLOADS + "?version=2.0.0", undefined, true, origin)).status, 400);
  assert.equal((await request("POST", DOWNLOADS, { url: "https://example.test" }, true, origin)).status, 400);
  assert.equal((await request("POST", "/api/admin/desktop/update/auto", undefined, true, origin)).status, 200);
  assert.deepEqual(outbound, []);
  const result = await request("POST", DOWNLOADS, undefined, true, { ...origin, Cookie: "session=private" });
  assert.deepEqual(result, { status: 200, body: { builds: {} } });
  assert.deepEqual(calls, [["POST", "/desktop/update/auto", undefined]]);
  assert.equal(outbound.length, 1);
  const [url, init] = outbound[0]!;
  assert.ok(init);
  assert.equal(url, "https://savalet.infinitescope.site/releases.json");
  assert.equal(init.method, "GET");
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, { Accept: "application/json" });
  assert.equal(init.body, undefined);
  assert.deepEqual((await request("POST", DOWNLOADS, undefined, true, origin)).body,
    { builds: { "linux-arm64": { version: "0.2.3", preview: true } } });
  assert.equal(outbound.length, 2);
});

test("manual downloads select the first matching official installer per platform and return no URLs", async (t) => {
  const { base, request } = await start(t, {
    localAuto: true,
    downloadsFetch: async () => Response.json({
      public: true,
      releases: [
        null,
        { version: "x/../0.2.4", preview: true, files: ["Savalet_x/../0.2.4_x64-setup.exe"] },
        { version: "0.2.4", preview: "false", files: ["Savalet_0.2.4_x64-setup.exe"] },
        { version: "0.2.3", preview: true, url: "https://example.test", files: [
          "Savalet_0.2.3_x64-setup.exe", "Savalet-0.2.3-macOS-arm64.dmg", "Savalet-0.2.3-Linux-x64.deb.sig",
          "https://example.test/Savalet-0.2.3-Linux-arm64.deb", "Savalet-0.2.2-macOS-x64.dmg",
        ] },
        { version: "0.2.2", preview: false, files: [
          "Savalet_0.2.2_x64-setup.exe", "Savalet-0.2.2-macOS-x64.dmg", "Savalet-0.2.2-Linux-x64.deb",
        ] },
      ],
    }),
  });
  assert.deepEqual(await request("POST", DOWNLOADS, undefined, false, { Origin: base }), {
    status: 200, body: { builds: {
      "win-x64": { version: "0.2.3", preview: true },
      "mac-arm64": { version: "0.2.3", preview: true },
      "mac-x64": { version: "0.2.2", preview: false },
      "linux-x64": { version: "0.2.2", preview: false },
    } },
  });
});

test("manual downloads reject unavailable, non-public, malformed and oversized indexes without exposing details", async (t) => {
  const upstream = [
    () => Response.redirect("https://example.test/secret"),
    () => new Response("private details", { status: 503 }),
    () => Response.json({ public: false, releases: [] }),
    () => Response.json({ public: true, releases: {} }),
    () => new Response("invalid json"),
    () => Response.json({ public: true, releases: [] }, { headers: { "Content-Length": "1000000" } }),
    () => Response.json({ public: true, releases: [], padding: "x".repeat(128 * 1024) }),
    () => { throw new Error("private timeout details"); },
  ];
  const { base, request } = await start(t, { downloadsFetch: async () => upstream.shift()!() });
  const count = upstream.length;
  for (let i = 0; i < count; i++) {
    const res = await request("POST", DOWNLOADS, undefined, true, { Origin: base });
    assert.equal(res.status, 502);
    assert.equal(res.body.error, "DOWNLOADS_UNAVAILABLE");
    assert.doesNotMatch(JSON.stringify(res.body), /private|secret/);
  }
  assert.equal(upstream.length, 0);
});

test("desktop window routes use the bridge without plugins and reject cross-origin requests", async (t) => {
  const { base, calls, request } = await start(t, { localAuto: true });
  const health = (await request("GET", "/health")).body;
  assert.equal(health.desktop_host, true);
  assert.equal(health.desktop_instance_id, INSTANCE_ID);
  assert.equal((await request("GET", "/api/health")).body.desktop_instance_id, undefined);
  for (const [method, action, body] of WINDOW_ROUTES) {
    const path = WINDOW + "/" + action;
    assert.deepEqual(await request(method, path, undefined, false, { Origin: base }), { status: 200, body });
    const denied = await request(method, path, undefined, true, { Origin: "http://example.test" });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, "ACTION_FORBIDDEN");
  }
  assert.deepEqual(calls, WINDOW_ROUTES.map(([method, action]) => [method, "/desktop/window/" + action, undefined]));
});

test("desktop routes require same origin or bearer and use native folder picking first", async (t) => {
  const { cwd, root, base, calls, request, setFolderState, toggle } = await start(t, { localAuto: true });
  assert.equal((await toggle("harness-dock")).status, 200);
  assert.equal((await request("GET", TERMINAL, undefined, false, { Referer: base + "/" })).status, 200);
  assert.equal((await request("GET", TERMINAL, undefined, false, { Referer: "http://example.test/" })).status, 403);
  assert.equal((await request("DELETE", TERMINAL + "/pty_1", undefined, false, {
    Origin: "http://example.test", "Sec-Fetch-Site": "cross-site",
  })).status, 403);
  calls.length = 0;
  assert.deepEqual((await request("POST", PICK_FOLDER, {}, false, { Origin: base })).body, { cancelled: false, path: root });
  setFolderState("cancel");
  assert.deepEqual((await request("POST", PICK_FOLDER, {})).body, { cancelled: true });
  setFolderState("unavailable");
  assert.deepEqual((await request("POST", PICK_FOLDER, {})).body, { cancelled: false, path: cwd });
  setFolderState("error");
  assert.deepEqual((await request("POST", PICK_FOLDER, {})).body, { cancelled: false, path: cwd });
  assert.deepEqual(calls, ["pickFolder", "pickFolder", "pickFolder", "fallbackFolder", "pickFolder", "fallbackFolder"]);
});

test("environment bridge accepts only the fixed loopback origin and carries its own bearer", async (t) => {
  const bridgeEnv = {
    SAVALET_DESKTOP_HOST: "1",
    SAVALET_DESKTOP_BRIDGE_URL: "http://127.0.0.1:8000",
    SAVALET_DESKTOP_BRIDGE_TOKEN: "desktop-bridge-secret",
  };
  for (const url of ["https://127.0.0.1:8000", "http://localhost:8000", "http://127.1:8000",
    "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:8000/path",
    "http://127.0.0.1:8000@other.test", "http://127.0.0.1:8000?x=1"]) {
    assert.equal(createDesktopBridgeClient({ ...bridgeEnv, SAVALET_DESKTOP_BRIDGE_URL: url }), null);
  }
  assert.equal(createDesktopBridgeClient({ ...bridgeEnv, SAVALET_DESKTOP_HOST: "0" }), null);
  assert.equal(createDesktopBridgeClient({ ...bridgeEnv, SAVALET_DESKTOP_BRIDGE_TOKEN: "" }), null);
  const requests: unknown[] = [];
  const upstream = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    if (req.url === "/desktop/pick-folder") {
      res.end('{"cancelled":true}');
    } else {
      res.writeHead(302, { Location: "/desktop/pick-folder" }).end();
    }
  });
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const { port } = await listenHttp(upstream, 0, "127.0.0.1");
  const bridge = createDesktopBridgeClient({
    ...bridgeEnv, SAVALET_DESKTOP_BRIDGE_URL: "http://127.0.0.1:" + port,
  })!;
  assert.deepEqual(await bridge.pickFolder(), { cancelled: true });
  await assert.rejects(bridge.request("GET", "/desktop/pty/sessions"));
  assert.deepEqual(requests, [
    ["POST", "/desktop/pick-folder", "Bearer desktop-bridge-secret"],
    ["GET", "/desktop/pty/sessions", "Bearer desktop-bridge-secret"],
  ]);
});

test("a Work checkpoint records the confirmed verifier exit and offers rollback after failure", async t => {
  const { request, root, toggle } = await start(t, {
    handler: async (ctx, deps) => {
      const created = await deps.tools!.invoke(ctx, {
        call_id: "write", tool_name: "local_notes.write",
        arguments: { workspace_id: args.workspace_id, rel_path: "data.txt", mode:"create", content:"staged" },
      });
      assert.equal(created.status,"success");
      const proposed = await deps.tools!.invoke(ctx, { call_id: "check", tool_name: VERIFIER_RUN_TOOL, arguments: args });
      assert.equal(proposed.status,"pending_approval");
      return {
        text: "等待验证", route:"AGENT_LOOP", evidence_ids:[], content_version:"test", warnings:["APPROVAL_REQUIRED"],
        usage: { model_calls:0, model_tier:"none", input_tokens:0, output_tokens:0, cached_tokens:0, latency_ms:0 },
      };
    },
  });
  await toggle("desktop-verifier");
  assert.equal((await request("PATCH","/api/admin/workspaces/ws_project",{allow_owner_write:true})).status,200);
  for (const code of [1,0]) {
    writeFileSync(join(root,args.rel_path),"process.exitCode = " + code + ";\n");
    const session_id = "check_task_" + code;
    const result = await request("POST","/api/chat",{
      session_id, workspace_id:args.workspace_id, interaction_mode:"work", permission_mode:"auto_write",
      message:"请在工作区创建 data.txt，然后运行测试。",
    });
    assert.equal(result.status,200);
    const { work_task: task, approvals: [approval] } = result.body;
    assert.equal(task.stage,"approval");
    assert.equal(task.verification,"bytes");
    const confirmed = await request("POST",CONFIRM,{ ...approval.arguments, approval_id:approval.approval_id });
    assert.equal(confirmed.body.exit_code,code);
    const { tasks: [after] } = (await request("GET","/api/admin/work-tasks?session_id="+session_id)).body;
    assert.equal(after.verification,code ? "failed" : "passed");
    assert.equal(after.stage,code ? "paused" : "completed");
    assert.equal(existsSync(join(root,"data.txt")),true);
    const undo = await request("POST","/api/admin/work-tasks/rollback",{ session_id, id:task.id });
    assert.equal(undo.body.task.stage,"rolled_back");
    assert.equal(existsSync(join(root,"data.txt")),false);
  }
});

const SHELL = "/api/admin/desktop/shell";
const CAPTURE = "/api/admin/desktop/capture";
const COMPANION = "desktop-companion";

test("only the host can activate the companion, and only local owner actions reach the shell", async (t) => {
  const { base, calls, request, toggle } = await start(t);
  const origin = { Origin: base };
  const post = (payload: unknown) => request("POST", SHELL, payload, true, origin);
  const connect = { action: "connect", english: false, dark: true };
  assert.equal((await request("POST", SHELL, connect, false, origin)).status, 403);
  for (const headers of [{}, { Origin: "https://example.org" }, { ...origin, "X-Forwarded-For": "127.0.0.1" }]) {
    assert.equal((await request("POST", SHELL, connect, true, headers)).status, 403);
  }
  for (const payload of [
    { action: "plugin", enabled: true }, { ...connect, enabled: true },
    { action: "preferences", hotkey: "Ctrl+Q" }, { action: "decide", decision: "exit" },
    { action: "preferences", notify_on_complete: "true" }, { action: "preferences", notify_on_complete: null },
    { action: "preferences", notification_style: "both" }, { action: "preferences", notification_style: null },
    { action: "preferences", font_scale: 150 }, { action: "preferences", font_scale: "huge" },
    { action: "preferences", notification_style: "popup", body: "untrusted" },
    { action: "show", target: "session", session_id: "../bad" },
    { action: "expand", url: "file:///etc/passwd" }, { action: "show", target: "new_chat", session_id: "extra" },
  ]) assert.equal((await post(payload)).status, 400);
  assert.equal((await post({ action: "reveal" })).status, 403);
  assert.equal((await post({ action: "preferences", hotkey: "off" })).status, 403);
  assert.deepEqual(calls, []);
  assert.equal((await post(connect)).status, 200);
  assert.deepEqual(calls.at(-1), ["POST", "/desktop/shell", { ...connect, enabled: false }]);
  assert.equal((await post({ action: "preferences", close_mode: "tray" })).status, 200);
  for (const notify_on_complete of [true, false]) {
    const command = { action: "preferences", notify_on_complete };
    assert.equal((await post(command)).status, 200);
    assert.deepEqual(calls.at(-1), ["POST", "/desktop/shell", command]);
  }
  for (const font_scale of ["sm", "md", "lg", "xl"]) {
    const command = { action: "preferences", font_scale };
    assert.equal((await post(command)).status, 200);
    assert.deepEqual(calls.at(-1), ["POST", "/desktop/shell", command]);
  }
  for (const notification_style of ["popup", "system"]) {
    const command = { action: "preferences", notification_style };
    assert.equal((await post(command)).status, 200);
    assert.deepEqual(calls.at(-1), ["POST", "/desktop/shell", command]);
  }
  assert.equal((await post({ action: "decide", decision: "ask", remember: false })).status, 200);
  assert.equal((await toggle(COMPANION)).status, 200);
  assert.deepEqual(calls.at(-1), ["POST", "/desktop/shell", { action: "plugin", enabled: true }]);
  assert.equal((await post({ action: "show", target: "session", session_id: "session-1" })).status, 200);
  assert.equal((await request("PATCH", PLUGINS + "/" + COMPANION, { installed: false })).status, 200);
  assert.deepEqual(calls.at(-1), ["POST", "/desktop/shell", { action: "plugin", enabled: false }]);
  assert.equal((await post({ action: "expand" })).status, 403);
  assert.equal((await request("PATCH", PLUGINS + "/" + COMPANION, { installed: true })).status, 200);
  assert.equal((await post({ action: "expand" })).status, 403);
  const browser = await start(t, { browser: true });
  assert.equal((await browser.request("POST", SHELL, connect, true, { Origin: browser.base })).status, 403);
});

test("drop previews are ephemeral and never truncate, append, overwrite, or accept paths", async (t) => {
  const { base, root, request, toggle } = await start(t);
  const preview = (name: string, text = "笔记正文") => request("POST", CAPTURE, {
    file_name: name, content_base64: Buffer.from(text).toString("base64"),
  }, true, { Origin: base });
  assert.equal((await preview("note.md")).status, 403);
  await toggle(COMPANION);
  await toggle("local-notes");
  assert.equal((await preview("../note.md")).status, 415);
  assert.equal((await preview(".env.txt")).status, 403);
  assert.equal((await preview("note.png")).status, 422); // supported type, missing image header
  assert.equal((await preview("note.zip")).status, 415);
  assert.equal((await preview("note.txt", "阅".repeat(90000))).status, 413);
  const result = await preview("note.txt");
  assert.equal(result.status, 200);
  assert.equal(result.body.text, "笔记正文");
  assert.equal(existsSync(join(root, "note.md")), false);
  assert.deepEqual((await request("GET", "/api/admin/attachments")).body.attachments, []);
  const save = (rel_path: string, mode = "create") => request("POST", "/api/admin/notes/confirm", {
    workspace_id: args.workspace_id, mode, rel_path, content: "note", source: "companion",
  }, true, { Origin: base });
  assert.equal((await save("../note.md")).status, 400);
  assert.equal((await save("note.md", "append")).status, 400);
  assert.equal((await save("note.js")).status, 400);
  await toggle("local-notes", false);
  assert.equal((await preview("note.txt")).body.error, "NOTES_DISABLED");
  await toggle(COMPANION, false);
  assert.equal((await save("note.md")).status, 403);
});

test("a failed native creation leaves the companion off and releases partial state", async t => {
  const { request, base, calls, toggle } = await start(t, { failCompanion: true });
  assert.equal((await toggle(COMPANION)).body.error, "COMPANION_UNAVAILABLE");
  assert.deepEqual(calls.at(-1), ["POST", "/desktop/shell", { action: "plugin", enabled: false }]);
  assert.equal((await request("POST", SHELL, { action: "expand" }, true, { origin: base })).status, 403);
});

test("companion setup can create missing notes, never redirect an existing library", async t => {
  const { request, base, toggle } = await start(t);
  const create = () => request("PUT", "/api/admin/workspaces/default-notes", {
    reset: true, create_only: true,
  }, true, { origin: base });
  assert.equal((await create()).status, 403);
  await toggle(COMPANION);
  const a = await create();
  assert.equal(a.status, 200);
  assert.equal((await create()).body.error, "WORKSPACE_EXISTS");
});
