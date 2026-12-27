import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { AuditTrail } from "@savalet/policy-core";
import { createSavaletServer, normalizeAppConfig } from "../index.ts";
import { ExtensionStore } from "./store.ts";

function temp(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "savalet-compat-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const sample = (format: string) => readFileSync(new URL("../../../../examples/compat/" + format + "-glossary/index.js", import.meta.url), "utf8");
const dsh = sample("dsh");
const upload = { action: "preview_runtime", format: "dsh", folder: "glossary", entry: "index.js", source: dsh };

test("a DSH discovery ticket pins a grant, ignores client script fields and exposes no source", async t => {
  const root = temp(t);
  const folder = join(root, ".dsh/vendor/guide");
  mkdirSync(join(folder, "skills/study"), { recursive: true });
  writeFileSync(join(folder, "skills/study/SKILL.md"), "---\nname: study\ndescription: Reading guide\n---\nPlan a reading session.");
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "guide", keywords: ["dsh-plugin"], main: "index.js" }));
  writeFileSync(join(folder, "index.js"), dsh);
  const store = new ExtensionStore(root, { home: root, env: {} });
  const { scan } = await store.manage({ action: "scan_plugins", path: "ignored" });
  assert.equal(scan?.candidates.length, 1);
  assert.doesNotMatch(JSON.stringify(scan), /Programming Interface|savalet-compat-/);
  const id = scan!.candidates[0]!.id;
  const stat = await store.manage({ action: "preview_candidate", id, source: dsh });
  assert.ok(stat.preview && !("runtime" in stat.preview));
  const { preview } = await store.manage({ action: "preview_runtime", id, source: "throw 1" });
  assert.ok(preview && "runtime" in preview && preview.runtime && preview.resources.length === 1);
  assert.doesNotMatch(JSON.stringify(preview), /Programming Interface/);
  const grant = { action: "grant", id: preview.id, confirm: true, tools: ["lookup_term"] };
  writeFileSync(join(folder, "index.js"), "throw 1");
  await store.manage(grant);
  const reloaded = new ExtensionStore(root, { home: root, env: {} });
  const run = { action: "test_runtime", id: preview.id, tool: "lookup_term", query: "API" };
  assert.equal((await reloaded.manage(run)).test?.text, "Application Programming Interface");
  await assert.rejects(reloaded.manage({ ...upload, folder: "guide", source: "throw 1", replace: preview.id }), /COMPAT_UNSUPPORTED/);
  assert.equal((await reloaded.manage(run)).test?.text, "Application Programming Interface");
  const replacement = (await reloaded.manage({ ...upload, folder: "guide", source: dsh.replace("Programming Interface", "Revised"),
    replace: preview.id })).preview!;
  const inflight = reloaded.manage(run);
  await reloaded.manage({ ...grant, id: replacement.id });
  await assert.rejects(inflight, /EXTENSION_REVOKED/);
  await assert.rejects(reloaded.manage(run), /PLUGIN_UNAVAILABLE/);
  const next = { ...run, id: replacement.id };
  assert.equal((await reloaded.manage(next)).test?.text, "Application Revised");
  const path = join(root, "extensions.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("Application Revised", "Other"));
  await assert.rejects(new ExtensionStore(root).manage(), /EXTENSION_STORE_INVALID/);
});

test("only explicitly selected tools run, with no Node APIs, ambient secrets or filesystem imports", async t => {
  const store = new ExtensionStore(temp(t));
  const source = [
    "export default api => {",
    " for (const name of ['report','second']) api.registerTool({",
    " name, description:'report',parameters:{type:'object',properties:{}},",
    " async execute(){return {content:[{type:'text',text:[typeof process,typeof fetch,typeof require,typeof Buffer,typeof WebAssembly].join(',')}]}}",
    " }); }",
  ].join("\n");
  const view = await store.manage({ ...upload, folder: "report", format: "pi", source });
  const id = view.preview!.id;
  const grant = { action: "grant", id, confirm: true };
  await assert.rejects(store.manage(grant), /INVALID_EXTENSION/);
  for (const tools of [[], ["report", "report"], ["missing"]]) {
    await assert.rejects(store.manage({ ...grant, tools }), /INVALID_EXTENSION/);
  }
  const entries = (await store.manage({ ...grant, tools: ["report"], source: "throw 1" })).entries;
  assert.doesNotMatch(JSON.stringify(entries), /second|WebAssembly/);
  const run = { action: "test_runtime", id, tool: "report" };
  assert.equal((await store.manage(run)).test?.text, Array(5).fill("undefined").join(","));
  await assert.rejects(store.manage({ ...run, tool: "second" }), /PLUGIN_UNAVAILABLE/);
  await assert.rejects(store.manage({ ...run, query: "extra" }), /INVALID_ARGUMENTS/);
  await assert.rejects(store.manage({ ...upload, source: "import 'node:fs';\n" + dsh }), /COMPAT_UNSUPPORTED/);
  await assert.rejects(store.manage({ ...upload, source: "while (true) {}" }), /COMPAT_TIMEOUT/);
  const slow = { ...upload, source: "while (true) {}" };
  const cancel = new AbortController();
  const running = Promise.allSettled([store.manage(slow, cancel.signal), store.manage(slow, cancel.signal)]);
  await assert.rejects(store.manage(slow), /COMPAT_BUSY/);
  cancel.abort();
  for (const result of await running) {
    assert.ok(result.status === "rejected" && result.reason.message === "EXTENSION_REVOKED");
  }
  await assert.rejects(store.manage({ ...upload, source: "globalThis.__result='{}';throw 1" }), /COMPAT_UNSUPPORTED/);
  await assert.rejects(store.manage({ ...upload, entry: "../index.js" }), /INVALID_EXTENSION/);
  await assert.rejects(store.manage({ ...upload, source: "a".repeat(131073) }), /COMPAT_UNSUPPORTED/);
  const current = store.manage(run);
  await store.manage({ action: "toggle", id, enabled: false });
  await assert.rejects(current, /EXTENSION_REVOKED/);
  await assert.rejects(store.manage(run), /PLUGIN_UNAVAILABLE/);
  await store.manage({ action: "remove", id });
  assert.equal(store.current().length, 0);
});

test("HTTP and streaming Work invoke only a literal, approved Pi tool without a model", async t => {
  const root = temp(t);
  const env = { SAVALET_OWNER_TOKEN: "synthetic-plugin-turn" };
  const config = normalizeAppConfig({
    server: { host: "127.0.0.1", port: 0 }, ipc: { endpoint: "http://127.0.0.1:8788" },
    workspaces: [{ id: "ws_notes", path: root, visibility: "owner-private", allow_owner_write: false }],
    local_admin: { enabled: true, allow_loopback_without_token: false },
  }, env);
  const audit = new AuditTrail();
  const llm = new MockLlmGateway({ handler: () => ({ text: "Unexpected model use" }) });
  const server = await createSavaletServer({ cwd: root, agent_home_dir: root, config, env, llm, audit, ipc: createMockSavaletdClient(), config_path: null });
  await server.listen(0, "127.0.0.1");
  t.after(async () => server.close());
  const post = (body: object, path = "/api/admin/extensions", headers = {}) => fetch(server.url + path, {
    method: "POST", headers: { Authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const scan = { action: "scan_plugins" };
  assert.deepEqual((await (await post(scan)).json()).scan.candidates, []);
  assert.equal((await post(scan, undefined, { Via: "1.1 proxy" })).status, 403);
  const view = await post({ ...upload, source: sample("pi"), format: "pi", entry: "hello.ts" });
  const id = (await view.json()).preview.id;
  const tool = "lookup_term_pi";
  assert.equal((await post({ action: "grant", id, confirm: true, tools: [tool] })).status, 200);
  const body = { interaction_mode: "work", message: "/plugin glossary/lookup_term_pi API" };
  const response = await post(body, "/api/chat");
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.match(result.answer.text, /Application Programming Interface/);
  assert.equal(result.answer.trace.length, 1);
  assert.equal(result.answer.trace[0].tool_name, "plugin.run");
  assert.equal(result.session_context.stats.tail_messages, 0);
  assert.doesNotMatch(result.session_context.title, /API/);
  assert.ok(audit.snapshot().some(row => row.action === "plugin.run" && row.target.entry_id === id));
  assert.doesNotMatch(JSON.stringify(audit.snapshot()), /Application Programming Interface|API/);
  const stream = await post({ ...body, message: "/plugin glossary/lookup_term_pi SDK" }, "/api/chat/stream");
  assert.match(await stream.text(), /Software Development Kit/);
  for (const changes of [{ interaction_mode: "chat" }, { strict_grounding: true }, { permission_mode: "auto_write" },
    { message: "/plugin glossary/unknown API" }, { message: "/plugin glossary/lookup_term_pi /etc/user" },
    { message: "/plugin glossary/lookup_term_pi" }, { attachment_ids: ["attachment"] }]) {
    assert.equal((await post({ ...body, ...changes }, "/api/chat")).status, 400, JSON.stringify(changes));
  }
  assert.equal((await post(body, "/api/chat", { Via: "1.1 proxy" })).status, 400);
  await post({ action: "toggle", id, enabled: false });
  assert.equal((await post(body, "/api/chat")).status, 400);
  assert.equal(llm.calls.length, 0);
  const followUp = await post({ interaction_mode: "chat", session_id: result.session_context.session_id,
    message: "请写一首关于冬天的短诗。" }, "/api/chat");
  assert.equal(followUp.status, 200);
  assert.ok(llm.calls.length > 0);
  assert.doesNotMatch(JSON.stringify(llm.calls), /lookup_term_pi|Application Programming Interface/);
});
