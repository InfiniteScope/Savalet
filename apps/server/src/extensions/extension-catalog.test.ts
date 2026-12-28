import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { AuditTrail } from "@savalet/policy-core";
import { ToolDiscovery, ToolRuntime } from "@savalet/tool-runtime";
import { describeToolResult, formatToolObservation } from "../../../../packages/orchestrator/src/routes/tool-observation.ts";
import { ExtensionStore, type Connection, type Skill } from "./store.ts";
import { withExtensions } from "./tools.ts";

function skill(name: string, description: string): Skill {
  return { kind: "skill", id: randomUUID(), name, description, body: "private " + name, references: {}, enabled: true };
}

function loaded(t: TestContext, data: (Skill | Connection)[], message: string) {
  const dir = mkdtempSync(join(tmpdir(), "savalet-selection-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  writeFileSync(join(dir, "extensions.json"), JSON.stringify(data));
  const store = new ExtensionStore(dir);
  assert.equal(store.current().length, data.length);
  const ctx: RequestContext = {
    request_id: "req", session_id: "s", message, received_at: "2026-01-01T10:00:00Z",
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["global"] }, location: { kind: "local" },
    interaction_mode: "work",
  };
  const audit = new AuditTrail();
  const controller = new AbortController();
  const runtime = withExtensions(new ToolRuntime(), store, ctx, audit, message, controller.signal);
  const tool_name = data[0]!.kind === "skill" ? "skill.read" : "mcp.read";
  const invoke = (args: Record<string, unknown>, extra: Partial<RequestContext> = {}) =>
    runtime.invoke({ ...ctx, ...extra }, { tool_name, call_id: "c", arguments: args });
  return { runtime, ctx, invoke, store, audit, controller, tool_name };
}

test("a repeated filter gives a fresh authorized cursor without replacing the explicit page", async t => {
  const data = Array.from({length: 16}, (_, i) => skill("part-" + i, i >= 10 ? "primary" : "a leaflet"));
  const { invoke, tool_name } = loaded(t, data, "primary and leaflet, instructions");
  const query = "leaflet";
  const first = await invoke({ discover: true, query });
  assert.equal(first.content.unseen_offset, undefined);
  const same = await invoke({ discover: true, query });
  assert.deepEqual(first.content.candidates, same.content.candidates);
  assert.equal(same.content.next_offset, 6);
  assert.equal(same.content.unseen_offset, 0);
  const describe = (r: typeof same) => formatToolObservation({tool_name,arguments:{discover:true},call_id:"a"}, r);
  assert.match(describe(same), /省略 query/);
  const next = await invoke({ discover: true, offset: same.content.unseen_offset });
  assert.equal((next.content.candidates as {label: string}[])[0]!.label, "part-10");
  for (const offset of [6, 12]) await invoke({ discover: true, offset });
  const end = await invoke({ discover: true, query });
  assert.equal(end.content.unseen_offset, null);
  assert.match(describe(end), /已看过全部候选/);
  assert.doesNotMatch(describe(end), /private/);
});

test("skills can use a warmed ranking without invalidating an outstanding next_offset", async t => {
  const data = Array.from({length: 20}, (_,i) => skill("source-" + i, "unrelated topic"));
  const current = loaded(t, data, "随手录下的话转成文字");
  const paging = loaded(t, data, "随手录下的话转成文字");
  const discovery = new ToolDiscovery({endpoint:{url:"http://localhost/api/embed",model:"test"},owner:"owner"});
  let ready = false;
  discovery.score = async (_q, _labels, active, options) => {
    options?.defer?.(() => ready && active?.() ? new Map([["source-18", 0.9]]) : undefined);
    return undefined;
  };
  for (const view of [current,paging]) await view.runtime.prepareDiscovery!(discovery);
  const first = await paging.invoke({discover:true});
  assert.equal(first.content.next_offset,6);
  ready = true;
  const next = await paging.invoke({discover:true,offset:first.content.next_offset});
  const start = await current.invoke({discover:true});
  assert.equal((next.content.candidates as {label:string}[])[0]!.label,"source-6");
  assert.equal((start.content.candidates as {label:string}[])[0]!.label,"source-18");
});

test("bounded private catalog, multilingual ranking, ties, and continuation outside the shortlist", async t => {
  const data = [
    skill("art", "blueprint"),
    skill("old-manual", "声学仿真"),
    ...Array.from({ length: 29 }, (_, i) => skill("manual-" + i, "directory")),
    skill("new-manual", "声学仿真 https://invalid.example/details hello@example.org C:\\Users\\example\\tax.pdf"),
  ];
  const { runtime, invoke, audit, tool_name } = loaded(t, data, "smart 声学仿真 new-manual");
  const definition = runtime.listTools()[0]!;
  assert.doesNotMatch(JSON.stringify(definition), /new-manual|声学|private|example|directory|@29/);
  assert.equal(definition.parameters.properties.name?.enum, undefined);
  assert.match(definition.description, /本轮相关技能或模板 1 个/);
  assert.match(definition.description, /用户点名了已授权技能/);
  assert.match(definition.description, /\{"name":"@32"\}/);
  const first = await invoke({ discover: true });
  assert.equal(first.content.total, 32);
  assert.equal(first.content.ambiguous, false);
  const top = (first.content.candidates as Record<string, unknown>[])[0]!;
  assert.equal(top.name, "@32");
  assert.equal(top.match, "exact");
  assert.equal((await invoke({ name: top.name })).content.text, "private new-manual");
  assert.doesNotMatch(JSON.stringify(first), /private|invalid\.example|hello@|tax\.pdf/);
  const ambiguous = await invoke({ discover: true, query: "声学仿真" });
  assert.equal(ambiguous.content.matched, 2);
  assert.equal(ambiguous.content.ambiguous, true);
  assert.match(describeToolResult(tool_name, ambiguous), /相近/);
  const observation = formatToolObservation({ tool_name, arguments: { discover: true }, call_id: "c" }, ambiguous);
  assert.match(observation, /"untrusted":true/);
  assert.match(observation, /"next_offset":6/);
  assert.match(observation, /"hint":".*询问/);
  assert.equal((await invoke({ discover: true, query: "smart" })).content.matched, 0);
  const seen = new Set<string>();
  let offset = 0;
  do {
    const result = await invoke({ discover: true, offset });
    const rows = result.content.candidates as { name: string }[];
    for (const row of rows) seen.add(row.name);
    offset = Number(result.content.next_offset ?? 0);
  } while (offset && offset < 32);
  assert.equal(seen.size, 32);
  assert.equal((await invoke({ name: "@29" })).content.text, "private manual-26");
  assert.doesNotMatch(JSON.stringify(audit.snapshot()), /private|声学|new-manual|example/);
  assert.ok(audit.snapshot().some(row => row.target.action === "discover"));
});

test("source exclusions narrow discovery and invocation, leaving unrelated readers intact", async t => {
  const data: (Skill|Connection)[] = [skill("glaze", "配色方案"),{
    id: randomUUID(), kind:"mcp", enabled:true, name:"Reader", url:"http://127.0.0.1:8000/mcp",
    readers:[{name:"query_notes",description:"配色材料",field:"q",fingerprint:"b".repeat(64)}],
  }];
  for (const [message,skillAllowed,mcpAllowed] of [
    ["分别用技能和 MCP 查询配色",true,true],
    ["不要查 MCP，按技能整理配色",true,false],
    ["Don't use any external plugins",false,false],
    ["Do not call MCP or skills",false,false],
    ["Don’t use skills, check local sources",false,true],
    ["只用 Savalet 的资料",false,false],
    ["不要用任何外部插件",false,false],
    ["这部分别用技能，只查 MCP",false,true],
    ["用技能，MCP 这次别查。",true,false],
    ["不向 MCP 发送查询",true,false],
    ["请不要使用所有插件",false,false],
    ["请查 MCP 不要用技能",false,true],
    ["别的技能和 MCP 能做什么？",true,true],
  ] as const) {
    const {runtime,ctx}=loaded(t,data,message);
    for (const [tool_name,allowed] of [["skill.read",skillAllowed],["mcp.read",mcpAllowed]] as const) {
      assert.equal(runtime.has(tool_name),allowed,message);
      assert.equal(runtime.listTools().some(t=>t.name===tool_name),allowed,message);
      const r=await runtime.invoke(ctx,{tool_name,call_id:"test",arguments:{discover:true}});
      assert.equal(r.status==="success",allowed,message);
      if (!allowed) assert.doesNotMatch(JSON.stringify(r.content),/配色|glaze|Reader/u);
    }
  }
});

test("discovery validates arguments, context, cancellation and each live grant after execution", async t => {
  const first = skill("posters", "Design diagrams");
  const second = skill("slides", "Presentation slides");
  const { store, invoke, controller } = loaded(t, [first, second], "Design slides");
  for (const extra of [{ offset: 2.5 }, { query: "diagrams" }, { reference: "file" }, { name: "posters" }, { summary: true }]) {
    assert.equal((await invoke({ discover: true, ...extra })).status, "failed");
  }
  for (const extra of [{ session_id: "another" }, { strict_grounding: true }, { interaction_mode: "chat" as const },
      { viewer: { role: "guest" as const, user_id: "owner", visible_scopes: ["blog-public"] } }]) {
    assert.equal((await invoke({ discover: true }, extra)).status, "denied");
  }
  const pending = invoke({ discover: true });
  await store.manage({ action: "toggle", id: second.id, enabled: false });
  const closed = await pending;
  assert.equal(closed.content.reason_code, "EXTENSION_REVOKED");
  assert.doesNotMatch(JSON.stringify(closed), /slides/);
  await store.manage({ action: "toggle", id: second.id, enabled: true });
  const next = await invoke({ discover: true });
  assert.equal(next.content.total, 1);
  assert.doesNotMatch(JSON.stringify(next), /slides/);
  assert.equal((await invoke({ name: "@2" })).status, "denied");
  controller.abort();
  assert.equal((await invoke({ discover: true })).status, "denied");
});

test("relevance hints handle multiple services, ambiguous topics and generic words without naming any source", async t => {
  const labels = ["石刻拓片", "石刻拓片", "木雕花纹", "漆器纹理"];
  const connections: Connection[] = labels.map((label, i) => ({
    id: randomUUID(), kind: "mcp", enabled: true, name: "Folder-" + i, url: "http://127.0.0.1:" + (8200 + i) + "/mcp",
    readers: [{ name: "search_notes", description: label + " records", field: "q", fingerprint: "a".repeat(64) }],
  }));
  const { runtime, invoke } = loaded(t, connections, "能帮我整理一下石刻拓片吗");
  const text = runtime.listTools()[0]!.description;
  assert.match(text, /只读服务 2 个，候选工具 2 个/);
  assert.doesNotMatch(text, /Folder|records|石刻|search_notes/);
  assert.equal((await invoke({ discover: true })).content.ambiguous, true);
  const common = loaded(t, connections, "show records");
  assert.match(common.runtime.listTools()[0]!.description, /只读服务 0 个，候选工具 0 个/);
  const browsing = await common.invoke({ discover: true });
  assert.equal(browsing.content.matched, 0);
  assert.equal(browsing.content.total, 4);
  assert.equal(browsing.content.ambiguous, false);
  const skills = loaded(t, labels.map((label, i) => skill("source-" + i, label + " records")), "records");
  assert.match(skills.runtime.listTools()[0]!.description, /本轮相关技能或模板 0 个/);
  assert.doesNotMatch(skills.runtime.listTools()[0]!.description, /可直接读/);
  const named = loaded(t, connections.map((item, i) => i === 3 ? { ...item, name: "工艺馆" } : item),
    "工艺馆的展品登记里，最新一件是哪年制作的？");
  const direct = named.runtime.listTools()[0]!.description;
  assert.match(direct, /用户本轮提到了已连接的服务.*先用 \{"discover":true\}.*省略 query/);
  assert.doesNotMatch(direct, /工艺馆|Folder|search_notes|漆器/);
  const selected = await named.invoke({ discover: true });
  assert.equal((selected.content.candidates as { label: string }[])[0]!.label, "工艺馆:search_notes");
  assert.doesNotMatch(text, /用户本轮提到了已连接的服务/);
});

test("all 384 authorized readers remain pageable without adding any service labels to the descriptor", async t => {
  const data: Connection[] = Array.from({ length: 32 }, (_, i) => ({
    id: randomUUID(), kind: "mcp", enabled: true, name: "Catalog-" + i, url: "http://127.0.0.1:" + (8200 + i) + "/mcp",
    readers: Array.from({ length: 12 }, (_, j) => ({
      name: "find_topic_" + j, description: "metadata only", field: "query", fingerprint: "a".repeat(64),
    })),
  }));
  const { runtime, invoke } = loaded(t, data, "Catalog-31 find_topic_11");
  assert.doesNotMatch(JSON.stringify(runtime.listTools()), /Catalog-|find_topic|metadata only|127\.0\.0/);
  assert.match(runtime.listTools()[0]!.description, /只读服务 1 个，候选工具 1 个/);
  const refs = new Set<string>();
  for (let offset = 0; offset < 384; offset += 6) {
    const page = await invoke({ discover: true, offset });
    assert.equal(page.content.total, 384);
    assert.equal(page.truncated, offset < 378);
    const rows = page.content.candidates as { tool: string; service: string }[];
    if (!offset) {
      assert.equal(page.content.ambiguous, false);
      assert.match(rows[0]!.tool, /^@t384-[0-9a-f]{12}$/);
      assert.equal(rows[0]!.service, "@s32" + rows[0]!.tool.slice(5));
    }
    for (const row of rows) refs.add(row.tool);
  }
  assert.equal(refs.size, 384);
});
