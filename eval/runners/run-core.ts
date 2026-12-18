/** Loopback-only core contract & real extension lifecycle. No personal configuration. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createCoreClient } from "@savalet/contracts";

const root = resolve(import.meta.dirname, "../..");
const binary = join(root, "target/release", process.platform === "win32" ? "savaletd.exe" : "savaletd");
const dir = mkdtempSync(join(root, "target", "core-test-"));
const large = process.argv.includes("--large");
const admin = randomUUID(), client = randomUUID(), owner = randomUUID();
function cli(args: string[], input = "", success = true) {
  // CLI has neither Node nor a package manager on PATH.
  const result = spawnSync(binary, args, { cwd: dir, windowsHide: true, encoding: "utf8", input,
    timeout: 10_000, env: { SystemRoot: process.env.SystemRoot, PATH: "", TEMP: dir, TMP: dir, TMPDIR: dir,
      SAVALET_CORE_TOKEN: client, SAVALET_IPC_TOKEN: admin } });
  if (result.error) throw result.error;
  assert.equal(result.status === 0, success, result.stderr);
  return result.stdout;
}
const put = (name: string, value: unknown) => writeFileSync(join(dir, name),
  typeof value === "string" ? value : JSON.stringify(value));
const active = { user_id: "owner", status: "active", category: "communication", scope: "global",
  visibility: "owner-private", origin: "explicit", value: "用中文，先给结论", entry_id: "pref" };
const profile = (entries: object[]) => put("data/user-profile.json", {
  schema_version: "savalet.user_profile_store.v2", user_id: "owner", entries,
});
async function scenario(personal: boolean) {
  profile([active, { ...active, status: "draft", value: "DRAFT" },
    { ...active, user_id: "foreign", value: "FOREIGN" },
    { ...active, scope: "ws:another", value: "ANOTHER" }]);
  const child = spawn(binary, ["--core", "--config", join(dir, "settings.yaml"), "--policy",
    join(root, "config/policy.default.yaml"), "--port", "0", "--no-watch", ...(personal ? ["--workbench"] : [])],
    { cwd: dir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir, TMPDIR: dir,
      SAVALET_CORE_TOKEN: client, SAVALET_OWNER_TOKEN: owner, SAVALET_IPC_TOKEN: admin,
      SAVALET_CORE_SCOPES: personal ? "ws:notes,user_profile" : "blog-public",
      SAVALET_CORE_IDLE_SECONDS: "3",
    } });
  let log = "";
  child.stdout.on("data", s => { log += s; });
  child.stderr.on("data", s => { log += s; });
  try {
    for (let n = 0; n < 200 && child.exitCode === null && !log.includes("listening on"); n++) await delay(50);
    const base = /http:\/\/127\.0\.0\.1:\d+/.exec(log)?.[0];
    assert.ok(base, log.slice(-450));
    const target = ["--config", "settings.yaml", "--port", new URL(base).port];
    cli(["--core", "--config", "settings.yaml", "--port", "0"], "", false);
    assert.match(cli([...target, "--brief", "copperplane"]), personal ? /private/ : /public/);
    const send = async (path: string, payload: unknown, secret: string = client, expected = 200, origin?: string) => {
      const r = await fetch(base + path, { method: "POST", redirect: "error", body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000), headers: { authorization: "Bearer " + secret,
          "content-type": "application/json", ...(origin ? { origin } : {}) } });
      assert.equal(r.status, expected, path + " " + r.status);
      return expected === 200 ? await r.json() : undefined;
    };
    const rpc = (method: string, params = {}) => send("/mcp", { jsonrpc: "2.0", id: 1, method, params });
    const call = async (name: string, args: unknown) => (await rpc("tools/call", { name, arguments: args })).result;
    const control = (action: string) => send("/core/v1/runtime", { action }, admin);
    await send("/mcp", {}, "", 401);
    await send("/mcp", {}, admin, 401);
    await send("/mcp", {}, client, 401, "https://irrelevant.invalid");
    await send("/core/v1/runtime", { action: "wake" }, client, 401);
    await send("/core/v1/personal", { op: "list" }, client, 401);
    await send("/core/v1/personal", { op: "read", key: "session:../profile" }, admin, 400);
    await send("/core/v1/personal", { op: "read", key: "session:SETTINGS" }, admin, 400);
    await send("/core/v1/personal", { op: "delete_session", key: "profile", revision: "fake" }, admin, 400);
    await send("/ipc/v1", {}, client, 401);
    await send("/ipc/v1", {}, admin, 401, "https://irrelevant.invalid");
    const link = { action: "attach", supervised: personal, config_path: join(dir, "settings.yaml"),
      data_dir: join(dir, "data"), sqlite_path: join(dir, "data/bench.sqlite") };
    await send("/core/v1/runtime", { ...link, supervised: !personal }, admin, 409);
    await send("/core/v1/runtime", { ...link, data_dir: join(dir, "notes") }, admin, 409);
    assert.equal((await send("/core/v1/runtime", link, admin)).attached, true);
    assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18" })).result.protocolVersion, "2025-06-18");
    const tools = (await rpc("tools/list")).result.tools.map((t: { name: string }) => t.name);
    assert.equal(tools.includes("savalet_get_user_profile"), personal);
    assert.equal((await call("savalet_propose_profile_draft", { query: "test" })).isError, true);
    assert.equal((await call("savalet_brief", { query: "fiction", visible_scopes: ["ws:notes"] })).isError, true);
    const query = { query: "copperplane", mode: "lexical", include_profile: personal };
    const brief = await send("/api/context/brief", query);
    assert.equal(brief.evidences.length, 1);
    assert.ok(brief.rendered_markdown.includes(brief.evidences[0].evidence_id));
    assert.equal((await send("/api/context/brief", { query: "copperplane" })).user_profile_markdown, undefined);
    assert.equal(brief.evidences[0].visibility, personal ? "ws:notes" : "blog-public");
    assert.doesNotMatch(JSON.stringify(brief), /sk-1234567890123456|DRAFT|ANOTHER|FOREIGN/);
    assert.equal((await call("savalet_search_evidence", { query: "copperplane", mode: "hybrid" })).isError, false);
    assert.equal((await call("savalet_brief", { ...query, workspace_id: personal ? "blog" : "notes" })).isError, true);
    const prefs = await call("savalet_get_user_profile", { query: "解释动态规划" });
    assert.equal(prefs.isError, !personal);
    if (!personal) {
      assert.equal(brief.user_profile_markdown, undefined);
      await send("/api/context/brief", { ...query, include_profile: true }, client, 403);
      console.log("public: scope, credentials, redaction, guest boundaries ok");
      return;
    }
    assert.match(brief.user_profile_markdown, /先给结论/);
    assert.match(prefs.content[0].text, /先给结论/);
    assert.match(cli([...target, "--prefs", "解释动态规划"]), /先给结论/);
    const interactive = cli([...target, "--tui"], "copperplane\n:prefs 解释动态规划\n:status\n:quit\n");
    assert.match(interactive, /private/);
    assert.match(interactive, /先给结论/);
    assert.match(interactive, /"running":false/);
    assert.doesNotMatch((await call("savalet_get_user_profile", { query: "不要使用我的偏好" })).content[0].text, /先给结论/);
    profile([]);
    assert.doesNotMatch(JSON.stringify(await send("/api/context/brief", query)), /先给结论/);
    assert.equal((await control("status")).running, false);
    const vault = createCoreClient(base, admin);
    const previous = await vault.read<Record<string, unknown>>("profile");
    assert.ok(previous.value && previous.revision);
    await vault.save("profile", previous.revision, { ...previous.value, rejected_fingerprints: [] });
    await assert.rejects(vault.save("profile", previous.revision, previous.value), /STORE_CONFLICT/);
    assert.equal((await vault.list()).items.some(row => row.id === "legacy"), true);
    const started = performance.now();
    const workers = await Promise.all(Array.from({ length: 6 }, () => control("wake")));
    const wakeMs = Math.round(performance.now() - started);
    assert.equal(new Set(workers.map(w => w.pid)).size, 1);
    const { url, pid } = workers[0];
    assert.equal(JSON.parse(cli([...target, "--wake"])).pid, pid);
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const health = await (await fetch(url + "/health")).json();
    assert.equal(health.ipc.ok, true);
    for (const [path, body] of [["models/embedding", { protocol: "openai" }],
      ["rag-settings", { document_parser: { provider: "builtin" } }]] as const) {
      const denied = await fetch(url + "/api/admin/" + path, {
        method: "PUT", headers: { authorization: "Bearer " + owner, origin: url, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(denied.status, 409);
      assert.match(await denied.text(), /CORE_REQUIRES_BRIDGE/);
    }
    const api = async (host: string, method = "GET") => {
      const r = await fetch(host + "/api/admin/sessions", { method, headers: {
        authorization: "Bearer " + owner, origin: host, "content-type": "application/json" },
        ...(method === "POST" ? { body: JSON.stringify({ title: "跨进程验证" }) } : {}) });
      assert.ok(r.ok, "sessions " + r.status);
      return r.json();
    };
    const prior = (await api(url)).sessions.find((s: {session_id: string}) => s.session_id === "legacy");
    assert.equal(prior?.preview, "旧版正文");
    if (large) {
      const times = [];
      for (let i = 0; i < 7; i++) {
        const t = performance.now();
        const result = await api(url);
        assert.equal(result.sessions.length, 1001);
        times.push(performance.now() - t);
      }
      console.log("1001 conversations, median list ms", times.sort((a,b) => a-b)[3]!.toFixed(2));
    }
    const profileWrite = await fetch(url + "/api/admin/profile", {
      method: "POST", headers: { authorization: "Bearer " + owner, origin: url, "content-type": "application/json" },
      body: JSON.stringify({ scope: "global", category: "communication", key: "format", value: "先讲实现代价", pinned: true }),
    });
    assert.ok(profileWrite.ok, "profile write " + profileWrite.status);
    assert.match(JSON.stringify(await send("/api/context/brief", query)), /先讲实现代价/);
    const created = (await api(url, "POST")).session;
    assert.equal((await vault.read<{ title: string }>(`session:${created.session_id}`)).value?.title, "跨进程验证");
    const mutate = async (method: string, body?: object) => {
      const r = await fetch(url + "/api/admin/sessions/legacy", { method,
        headers: { authorization: "Bearer " + owner, origin: url, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      assert.ok(r.ok, method + " " + r.status);
    };
    const old = await vault.read("session:legacy");
    await mutate("PATCH", { title: "已修改", archived: true });
    await assert.rejects(vault.save("session:legacy", old.revision, old.value), /STORE_CONFLICT/);
    await mutate("DELETE");
    assert.equal((await vault.read("session:legacy")).value, null);
    console.log("wake: 6 requests, one runtime, IPC ok", wakeMs, "ms");
    const hold = request(url + "/api/admin/sessions", { method: "POST",
      headers: { authorization: "Bearer " + owner, origin: url, "content-type": "application/json" } });
    const response = once(hold, "response");
    hold.write("{");
    await delay(3500);
    assert.equal(JSON.parse(cli([...target, "--status"])).pid, pid);
    hold.end("}");
    const [reply] = await response;
    reply.resume();
    assert.equal(reply.statusCode, 201);
    async function idle() {
      for (let n = 0; n < 70; n++) {
        await delay(150);
        if (!(await control("status")).running) return;
      }
      throw new Error("idle timeout");
    }
    await idle();
    assert.equal((await send("/api/context/brief", query)).evidences.length, 1);
    assert.match(JSON.stringify(await send("/api/context/brief", query)), /先讲实现代价/);
    const again = performance.now();
    const next = await control("wake");
    console.log("repeat wake ms", Math.round(performance.now() - again));
    assert.notEqual(next.pid, pid);
    assert.ok((await api(next.url)).sessions.some((s: {title:string}) => s.title === "跨进程验证"));
    await idle();
    console.log("personal: preferences revoked, idle/restart, session retention and cold retrieval ok");
    const last = await control("wake");
    const done = once(child, "exit");
    child.kill();
    await done;
    const live = () => {
      try { process.kill(last.pid, 0); return true; }
      catch (err) { if ((err as NodeJS.ErrnoException).code === "ESRCH") return false; throw err; }
    };
    for (let i = 0; i < 25 && live(); i++) await delay(100);
    assert.ok(!live(), "worker must exit on parent pipe EOF before idle timeout");
    console.log("parent exit: released supervised workbench");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }
}
try {
  cli(["--init-core", "本地 笔记"]);
  cli(["--init-core", "本地 笔记"], "", false);
  cli(["--core", "--index-stdin"], "", false);
  cli(["--status", "--wake"], "", false);
  const fresh = "本地 笔记/config/savalet.local.yaml";
  put("本地 笔记/notes/one.md", "freshpaper standalone");
  const local = cli(["--core", "--tui", "--config", fresh, "--port", "0"], "freshpaper\n:quit\n");
  assert.match(local, /未找到匹配资料/); // Public scope by default. No notes grant.
  assert.doesNotMatch(local, /freshpaper standalone/);
  const standalone = spawn(binary, ["--config", fresh, "--core", "--port", "0"], {
    cwd: dir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, PATH: "", TEMP: dir, TMP: dir, TMPDIR: dir,
      SAVALET_CORE_TOKEN: client, SAVALET_CORE_SCOPES: "ws:notes" },
  });
  let output = "";
  standalone.stdout.on("data", s => { output += s; });
  standalone.stderr.on("data", s => { output += s; });
  try {
    for (let n = 0; n < 200 && standalone.exitCode === null && !output.includes("listening on"); n++) await delay(50);
    const port = /127\.0\.0\.1:(\d+)/.exec(output)?.[1];
    assert.ok(port, output);
    assert.match(cli(["--config", fresh, "--port", port, "--brief", "freshpaper"]), /standalone/);
    console.log("standalone: empty PATH, generated config, real local search ok");
  } finally {
    if (standalone.exitCode === null) {
      const exited = once(standalone, "exit");
      standalone.kill();
      await exited;
    }
  }
  for (const name of ["data", "scripts", "blog", "notes"]) mkdirSync(join(dir, name));
  mkdirSync(join(dir, "data/sessions"));
  if (large) {
    const messages = Array.from({ length: 40 }, (_, i) => ({
      id: String(i), role: i % 2 === 0 ? "user" : "assistant", created_at: "2026-01-01",
      text: "知识库检索测试资料".repeat(36),
    }));
    for (let i = 0; i < 1000; i++) {
      put("data/sessions/chat_" + i + ".json", { schema_version: "savalet.session.v1", session_id: "chat_" + i,
        created_at: "2026-01-01", updated_at: "2026-01-01", title: "合成对话 " + i, messages });
    }
  }
  put("data/sessions/incomplete.json", "{");
  put("data/sessions/legacy.json", {
    schema_version: "savalet.session.v1", session_id: "legacy", title: "旧会话", partition_id: null,
    created_at: "2026-01-01", updated_at: "2026-01-01", messages: [{ id: "test", text: "旧版正文", role: "user", created_at: "2026-01-01" }],
  });
  put("scripts/start-local.mjs", "import " + JSON.stringify(pathToFileURL(join(root, "scripts/start-local.mjs")).href) + ";");
  put("blog/article.md", "copperplane public sk-1234567890123456");
  put("notes/notes.md", "copperplane private sk-1234567890123456");
  put("settings.yaml", `deployment:
  mode: local
storage:
  data_dir: ./data
  sqlite_path: ./data/bench.sqlite
local_admin:
  enabled: true
watcher:
  enabled: false
document_parser:
  provider: disabled
embedding:
  provider: hashing
  dimensions: 256
workspaces:
  - id: blog
    path: ./blog
    name: Blog
    visibility: blog-public
    default_depth: deep-index
    allow_owner_write: false
  - id: notes
    path: ./notes
    name: Notes
    visibility: "ws:notes"
    default_depth: deep-index
    allow_owner_write: false
`);
  put("data/rag-settings.json", { document_parser: { provider: "builtin" } });
  cli(["--core", "--config", "settings.yaml", "--port", "0"], "", false);
  put("data/rag-settings.json", {});
  const one = cli(["--core", "--tui", "--config", "settings.yaml", "--port", "0"], "copperplane\n:quit\n");
  assert.match(one, /copperplane public/);
  assert.doesNotMatch(one, /copperplane private/);
  await scenario(false);
  await scenario(true);
} finally {
  // Windows can keep the child's working directory open briefly after pipe EOF.
  for (let attempt = 0; ; attempt++) {
    try { rmSync(dir, { recursive: true, force: true }); break; }
    catch (error) {
      if (attempt >= 30) throw error;
      await delay(200);
    }
  }
}
