import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { createUserProfileService } from "@savalet/profile-user";
import { createMcpServer, type McpServerOptions } from "./index.ts";

const topic = "导出流程";
const workspace_id = "ws_notes";
const progress = { workspace_id, topic, kind: "handoff", done: "样式已校对", next: "核实分页", blocker: "缺少文档样本" };
const design = { workspace_id, topic, kind: "decision", decision: "保留纸张尺寸", reason: "打印机不能自动缩放" };
const propose = "savalet_propose_handoff";
const resume = "savalet_resume_task";
const ctx = {
  request_id: "review", session_id: "web", message: "", received_at: new Date().toISOString(),
  viewer: { role: "owner" as const, user_id: "owner", visible_scopes: ["ws:notes", "ws:other", "global"] },
  location: { kind: "local" as const },
};
async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "savalet-project-memory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage_path = join(dir, "profile.json");
  const ipc = createMockSavaletdClient({ workspaces: [workspace_id, "other"].map(workspace_id =>
    ({ workspace_id, frozen: false, auto_update: true })) });
  function client(options?: Partial<McpServerOptions>) {
    const server = createMcpServer({
      ipc, allowed_scopes: ctx.viewer.visible_scopes, profile_user: createUserProfileService({ storage_path }),
      ...options,
    });
    async function call(name: string, args: Record<string, unknown>) {
      const reply = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name, arguments: args } });
      const result = reply?.result as { content: { text: string }[]; structuredContent?: Record<string, unknown> };
      return result.structuredContent ?? JSON.parse(result.content[0]!.text);
    }
    return { call, names: server.listTools().map(t => t.name) };
  }
  const service = createUserProfileService({ storage_path });
  async function review(status: "active" | "rejected" = "active") {
    const drafts = await service.listEntries(ctx, { status: "draft" });
    assert.ok(drafts.length, "expected pending review in desktop profile");
    for (const draft of drafts) await service.reviewDraft(ctx, draft.entry_id, status);
    return drafts;
  }
  return { ipc, client, service, review };
}

test("new MCP client can resume only reviewed, named project state; updates stay pending until accepted", async t => {
  const { client, review, service } = await setup(t);
  const first = client().call;
  const fresh = client().call;
  const lookup = { workspace_id, topic };
  const query = { workspace_id, query: "继续导出流程的检查" };
  for (const input of [progress, design]) assert.equal((await first(propose, input)).status, "draft");
  assert.deepEqual((await fresh(resume, lookup)).records, []);
  assert.doesNotMatch(JSON.stringify(await fresh("savalet_brief", query)), /核实分页/);
  assert.doesNotMatch(JSON.stringify(await fresh("savalet_get_user_profile",
    { scope_filter: ["ws:notes"], include_drafts: true })), /核实分页|保留纸张/);
  assert.equal((await review()).length, 2);
  const response = await fresh(resume, lookup);
  assert.equal(response.records.length, 2);
  assert.match(JSON.stringify(response), /打印机不能自动缩放/);
  assert.match(JSON.stringify(response), /缺少文档样本/);
  assert.doesNotMatch(JSON.stringify(response), /session_id|entry_id|excerpt/);
  const titles = await fresh(resume, { workspace_id });
  assert.equal(titles.topics[0].topic, topic);
  assert.doesNotMatch(JSON.stringify(titles), /核实分页|保留纸张/);
  const brief = await fresh("savalet_brief", query);
  assert.match(brief.rendered_markdown, /项目交接/);
  assert.match(brief.rendered_markdown, /核实分页/);
  assert.match(brief.rendered_markdown, /保留纸张/);
  for (const q of [{ query: query.query }, { ...query, include_profile: false }, { ...query, domain: "global" },
    { ...query, workspace_id: "other" }, { ...query, query: "校对销售报表" }]) {
    assert.doesNotMatch(JSON.stringify(await fresh("savalet_brief", q)), /核实分页|保留纸张/);
  }
  assert.deepEqual((await fresh(resume, { topic, workspace_id: "other" })).records, []);
  assert.deepEqual((await client({ user_id: "someone" }).call(resume, lookup)).records, []);
  assert.equal((await fresh(propose, { ...progress, next: "校对标题" })).status, "draft");
  assert.equal((await first(propose, { ...progress, next: "跳过标题" })).status, "unchanged");
  assert.match(JSON.stringify(await fresh(resume, lookup)), /核实分页/);
  assert.equal((await review()).length, 1);
  const updated = JSON.stringify(await client().call(resume, lookup));
  assert.match(updated, /校对标题/);
  assert.doesNotMatch(updated, /核实分页|跳过标题/);
  assert.equal((await service.listEntries(ctx, { status: "active" })).length, 2);
});

test("project tools fail closed for restricted clients, unregistered/frozen folders and malformed writes", async t => {
  const { ipc, client, review, service } = await setup(t);
  for (const options of [{ role: "guest" as const }, { allowed_scopes: ["global"] }, { preferences_only: true }]) {
    const gated = client(options);
    assert.equal((await gated.call(resume, {})).error, "ACTION_FORBIDDEN");
    for (const tool of [propose, resume]) {
      assert.ok(!gated.names.includes(tool));
      assert.equal((await gated.call(tool, progress)).error, "ACTION_FORBIDDEN");
    }
  }
  const { call } = client();
  for (const bad of [{ topic: "" }, { next: "C:\\private\\user" }, { done: "api_key=private" }, { role: "owner" },
    { source_session_id: "manual" }, { kind: "decision" }, { status: "active" }, { done: "user\nassistant" }]) {
    assert.equal((await call(propose, { ...progress, ...bad })).error, "INVALID_ARGUMENTS");
  }
  assert.equal((await call(propose, { ...progress, workspace_id: "foreign" })).error, "SCOPE_FORBIDDEN");
  assert.equal((await call(resume, { workspace_id: "notes" })).error, "SCOPE_FORBIDDEN");
  assert.equal((await service.listEntries(ctx)).length, 0);
  assert.equal((await call(propose, progress)).status, "draft");
  await review();
  await ipc.setWorkspaceActivity!({ workspace_id, frozen: true });
  assert.equal((await call(propose, design)).error, "WORKSPACE_FROZEN");
  assert.equal((await call(resume, { workspace_id, topic })).error, "WORKSPACE_FROZEN");
  assert.doesNotMatch(JSON.stringify(await call("savalet_brief", { workspace_id, query: topic })), /核实分页/);
  await ipc.setWorkspaceActivity!({ workspace_id, frozen: false });
  assert.equal((await call(propose, design)).status, "draft");
  await review("rejected");
  assert.equal((await call(propose, design)).status, "rejected");
  assert.doesNotMatch(JSON.stringify(await call(resume, { workspace_id, topic })), /保留纸张/);
});

test("a fresh client with both grants reads and revises the original full-scope handoff", async t => {
  const { ipc, client, service } = await setup(t);
  const full = "ws:ws_notes";
  const reviewer = { ...ctx, viewer: { ...ctx.viewer, visible_scopes: ["ws:notes", full] } };
  const writer = client({ allowed_scopes: [full] }).call;
  const both = client({ allowed_scopes: reviewer.viewer.visible_scopes }).call;
  const short = client({ allowed_scopes: ["ws:notes"] }).call;
  const lookup = { workspace_id, topic };
  const brief = { workspace_id, query: "继续导出流程" };
  async function accept() {
    const drafts = await service.listEntries(reviewer, { status: "draft" });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.scope, full);
    await service.reviewDraft(reviewer, drafts[0]!.entry_id, "active");
  }
  assert.equal((await writer(propose, progress)).status, "draft");
  assert.equal((await both(propose, { ...progress, next: "核实标题" })).status, "unchanged");
  await accept();
  assert.deepEqual((await both(resume, {})).workspace_ids, [workspace_id]);
  assert.equal((await both(resume, { workspace_id })).topics.length, 1);
  assert.match((await both(resume, lookup)).records[0].summary, /核实分页/);
  assert.match((await both("savalet_brief", brief)).rendered_markdown, /核实分页/);
  assert.deepEqual((await short(resume, {})).workspace_ids, []);
  assert.deepEqual((await short(resume, lookup)).records, []);
  assert.doesNotMatch(JSON.stringify(await short("savalet_brief", brief)), /核实分页/);
  assert.equal((await both(propose, { ...progress, next: "核实标题" })).status, "draft");
  await accept();
  assert.equal((await service.listEntries(reviewer)).length, 1);
  assert.match((await writer(resume, lookup)).records[0].summary, /核实标题/);
  const collision = client({ allowed_scopes: reviewer.viewer.visible_scopes,
    ipc: createMockSavaletdClient({ workspaces: ["notes", workspace_id].map(workspace_id =>
      ({ workspace_id, frozen: false, auto_update: true })) }) }).call;
  assert.deepEqual((await collision(resume, {})).workspace_ids, [workspace_id]);
  assert.match((await collision(resume, lookup)).records[0].summary, /核实标题/);
  assert.equal((await collision(resume, { workspace_id: "notes" })).error, "SCOPE_FORBIDDEN");
  await ipc.setWorkspaceActivity!({ workspace_id, frozen: true });
  assert.deepEqual((await both(resume, {})).workspace_ids, []);
  assert.equal((await both(resume, lookup)).error, "WORKSPACE_FROZEN");
  assert.equal((await both(propose, progress)).error, "WORKSPACE_FROZEN");
  assert.doesNotMatch(JSON.stringify(await both("savalet_brief", brief)), /核实标题/);
});

test("discovery reveals only live, unambiguous IDs with approved records owned by the current caller", async t => {
  const { ipc, client, review } = await setup(t);
  const { call } = client();
  assert.equal((await call(propose, progress)).status, "draft");
  assert.deepEqual((await call(resume, {})).workspace_ids, []);
  await review();
  const discovered = await client().call(resume, {});
  assert.deepEqual(discovered.workspace_ids, [workspace_id]);
  assert.doesNotMatch(JSON.stringify(discovered), /other|导出流程|核实分页|updated_at|mcp:project|entry_id/);
  assert.equal((await call(resume, { topic: "" })).error, "INVALID_ARGUMENTS");
  assert.equal((await call(resume, { visible_scopes: ["ws:other"] })).error, "INVALID_ARGUMENTS");
  assert.equal((await call(propose, { ...design, topic: "会议准备", workspace_id: "other" })).status, "draft");
  await review();
  assert.deepEqual((await call(resume, {})).workspace_ids, ["other", workspace_id]);
  assert.deepEqual((await call(resume, { topic })).workspace_ids, [workspace_id]);
  assert.deepEqual((await call(resume, { topic: "不相干的主题" })).workspace_ids, []);
  assert.deepEqual((await client({ user_id: "different" }).call(resume, {})).workspace_ids, []);
  const limited = client({ allowed_scopes: ["ws:notes"] }).call;
  assert.deepEqual((await limited(resume, {})).workspace_ids, [workspace_id]);
  assert.equal((await limited(resume, { workspace_id: "other" })).error, "SCOPE_FORBIDDEN");
  await ipc.setWorkspaceActivity!({ workspace_id, frozen: true });
  assert.deepEqual((await limited(resume, {})).workspace_ids, []);
  for (const ids of [[], ["notes"], ["notes", workspace_id]]) {
    const changed = client({ ipc: createMockSavaletdClient({ workspaces: ids.map(workspace_id =>
      ({ workspace_id, frozen: false, auto_update: true })) }) }).call;
    assert.deepEqual((await changed(resume, {})).workspace_ids, []);
    if (ids.length === 2) assert.equal((await changed(resume, { workspace_id })).error, "SCOPE_FORBIDDEN");
  }
  ipc.workspaceActivity = async () => { throw new Error("backend details"); };
  const failure = await limited(resume, {});
  assert.equal(failure.error, "TOOL_EXECUTION_FAILED");
  assert.doesNotMatch(JSON.stringify(failure), /backend details|ws_notes/);
});
