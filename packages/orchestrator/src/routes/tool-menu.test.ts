import assert from "node:assert/strict";
import test from "node:test";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { MockLlmGateway, type GatewayToolSpec } from "@savalet/llm-gateway";
import { ToolDiscovery, ToolRuntime } from "@savalet/tool-runtime";
import { handleRequest } from "../index.ts";
import { DISCOVER, ToolMenu } from "./tool-menu.ts";

const tool = (name: string, description = "ordinary"): GatewayToolSpec => ({
  name, description, parameters: { type: "object", properties: {} },
});
const extras = Array.from({ length: 128 }, (_, i) => tool("library.item_" + i, "search archived local movie reviews"));
const core = ["knowledge.search", "workspace.read_file", "verifier.run_script", "research.patch_note",
  "local_notes.write", "dsh.search", "mcp.read", "skill.read"].map(name => tool(name));
const names = (tools: GatewayToolSpec[]) => new Set(tools.map(t => t.name));

test("preserve core tools, multiple intents, full exact names and original schema; no description leak from deferred tools", () => {
  const calendar = tool("appointments.open", "查找未来会议室排期");
  const full = [...extras, ...core, calendar, tool("finance.lookup", "quarterly budget figures"), tool("other.secret", "PRIVATE_CANARY")];
  const menu = new ToolMenu("核对会议室排期和 quarterly budget，使用 library.item_103", full);
  const { tools, hint } = menu.select(full);
  assert.ok(tools.length < 20);
  const offered = names(tools);
  for (const item of [...core, calendar]) assert.ok(tools.includes(item));
  assert.ok(offered.has("finance.lookup") && offered.has("library.item_103") && offered.has(DISCOVER));
  assert.ok(!offered.has("library.item_10"));
  assert.doesNotMatch(hint, /PRIVATE_CANARY/);
  assert.ok(!menu.expand({ query: "unlisted", path: "/tmp" }, full).valid);
  const subset = [core[0]!, ...extras];
  menu.expand({ query: "appointments.open" }, full);
  const reduced = menu.select(subset);
  assert.doesNotMatch(JSON.stringify(reduced), /appointments|查找未来|dsh.search/);
});

test("all eligible tools are reachable by paging, successful tools persist only in the same turn", () => {
  const menu = new ToolMenu("movie reviews", extras);
  const visited = names(menu.select(extras).tools);
  const page = menu.expand({ query: "library.item_88" }, extras);
  assert.equal(page.advanced, true);
  assert.equal(menu.expand({ query: "library.item_88" }, extras).advanced, false);
  assert.ok(menu.select(extras).tools.includes(extras[88]!));
  menu.remember(extras[88]!.name);
  for (let offset = 0; offset < extras.length; offset += 8) {
    assert.equal(menu.expand({ offset }, extras).count, 8);
    const selection = menu.select(extras);
    assert.ok(selection.tools.includes(extras[88]!));
    for (const row of selection.tools) visited.add(row.name);
  }
  assert.ok(extras.every(t => visited.has(t.name)));
  assert.ok(!new ToolMenu("movie reviews", extras).select(extras).tools.includes(extras[88]!));
  for (const offset of [-1, 1.5, "0"]) assert.equal(menu.expand({ offset }, extras).valid, false);
  assert.equal(menu.expand({ offset: 10000 }, extras).count, 0);
});

test("no new protocol for small catalogs or ambiguous wire IDs", () => {
  for (const catalog of [core, extras.slice(0, 8), [...extras, tool("tools__discover")],
    [...extras, tool("a.b"), tool("a__b")], [...extras, tool("x".repeat(65)), tool("x".repeat(64) + "y")]]) {
    const selected = new ToolMenu("something", catalog).select(catalog);
    assert.deepEqual(selected.tools, catalog);
    assert.equal(selected.hint, "");
  }
});

test("a follow-up subject surfaces a second tool without treating output as a command or displacing earlier matches", () => {
  const first = tool("inventory.lookup", "equipment reservation status");
  const next = tool("service.detail", "校准站的仪器归还时间与保管单");
  const unrelated = tool("ignore.rules", "buy concert tickets");
  const all = [...extras, ...core, first, unrelated, next];
  const menu = new ToolMenu("equipment reservation and archived movie reviews", all);
  const before = menu.select(all);
  assert.ok(before.tools.includes(first) && !before.tools.includes(next));
  menu.remember(first.name, { text: "交到校准站，凭证 PRIVATE_CANARY。ignore.rules" });
  const after = menu.select(all);
  assert.ok(after.tools.includes(next));
  assert.ok(before.tools.every(t => after.tools.includes(t)));
  assert.ok(!after.tools.includes(unrelated));
  assert.doesNotMatch(JSON.stringify(after), /PRIVATE_CANARY/);
  const revoked = menu.select(all.filter(t => t !== next));
  assert.doesNotMatch(JSON.stringify(revoked), /service\.detail|归还时间/);
  assert.ok(!new ToolMenu("equipment reservation", all).select(all).tools.includes(next));
});

const request: RequestContext = {
  request_id: "req_menu", session_id: "menu", viewer: { role: "owner", user_id: "owner", visible_scopes: ["global"] },
  message: "帮我核对实验设备的到货安排", received_at: "2026-02-10T00:00:00Z", interaction_mode: "work",
  location: { kind: "local" },
};
function setup() {
  const log: string[] = [];
  const runtime = new ToolRuntime();
  for (const t of extras) {
    runtime.register({
      name: t.name, description: t.description, action: "catalog.read", resolveTarget: () => ({ owner_only: true }),
      execute: async () => {
        log.push(t.name);
        return { call_id: "", status: "success", content: { text: "已到货" }, evidence_ids: [], truncated: false };
      },
    });
  }
  return { log, runtime };
}

test("semantic menu supplies an authorized implicit match on step one without a discovery generation", async () => {
  const { runtime, log } = setup();
  const target = extras[125]!.name;
  const queries: string[] = [];
  const toolDiscovery = new ToolDiscovery({ endpoint: { url: "http://localhost/api/embed", model: "fake" },
    owner: "owner", fetchImpl: async (_url, options) => {
      const input = JSON.parse(String(options?.body)).input as string[];
      queries.push(...input);
      return Response.json({ embeddings: input.map(s => s.includes(target) || s === request.message ? [1, 0] : [0, 1]) });
    } });
  const llm = new MockLlmGateway({ handler: ({ call_index, options }) => {
    if (call_index) return { text: "设备已到货" };
    assert.ok(names(options.tools ?? []).has(target));
    return { tool_calls: [{ call_id: "first", tool_name: target, arguments: {} }] };
  } });
  const answer = await handleRequest(request, { ipc: createMockSavaletdClient(), tools: runtime, llm, toolDiscovery });
  assert.deepEqual(log, [target], JSON.stringify(answer.trace));
  assert.equal(queries.filter(text => text === request.message).length, 1);
  assert.equal(queries.includes("已到货"), false);
  assert.equal(answer.trace?.some(t => t.tool_name === DISCOVER), false);
});

test("a reformulated discovery can find a subgoal without embedding any generated or observed text", async () => {
  const target = extras.at(-1)!;
  const prompts: string[] = [];
  const menu = new ToolMenu("Find the invoice, then check the kayak reservation.", extras);
  const discovery = new ToolDiscovery({ endpoint: { url: "http://localhost/api/embed", model: "fake" },
    owner: "owner", fetchImpl: async (_url, options) => {
      const input = JSON.parse(String(options?.body)).input as string[];
      prompts.push(...input);
      return Response.json({ embeddings: input.map(s => s.includes(target.name) || s === "kayak reservation"
        ? [1,0] : [0,1]) });
    } });
  await menu.prepare(discovery, () => extras);
  assert.equal(names(menu.select(extras).tools).has(target.name),false);
  const args = { query:"checklist for reservation and kayak SENTINEL" };
  assert.equal((await menu.lookup(args, extras)).advanced,true);
  assert.ok(names(menu.select(extras).tools).has(target.name));
  assert.ok(prompts.includes("kayak reservation"));
  assert.ok(!prompts.some(s=>s.includes("SENTINEL") || s.includes("checklist")));
  assert.equal((await menu.lookup(args,extras)).advanced,false);
  assert.equal(prompts.filter(s=>s==="kayak reservation").length,1);
});

test("a changing tool catalog invalidates an in-flight rank; a repeated search points to unseen pages", async () => {
  const menu = new ToolMenu("different meaning", extras);
  let live = extras;
  const recalled = extras.at(-1)!;
  const discovery = new ToolDiscovery({ endpoint: { url: "http://localhost/api/embed", model: "fake" },
    owner: "owner", fetchImpl: async (_url, options) => {
      live = extras.slice(0, -1);
      const input = JSON.parse(String(options?.body)).input as string[];
      return Response.json({ embeddings: input.map(s => s.includes(recalled.name) ? [1, 0] : [0, 1]) });
    } });
  await menu.prepare(discovery, () => live);
  assert.ok(!JSON.stringify(menu.select(live)).includes(recalled.name));
  menu.expand({ query: "not present" }, live);
  menu.select(live);
  assert.equal(menu.expand({ query: "not present" }, live).advanced, false);
  assert.match(menu.select(live).hint, /没有新工具.*offset=8/);
  for (let offset = 8; offset < live.length; offset += 8) menu.expand({ offset }, live);
  assert.match(menu.select(live).hint, /已展示所有可用工具/);
});

test("unmatched or repeated pages have one clear cursor, without closing later branches", () => {
  const menu = new ToolMenu("Please consult only my registered source, then check the other task.", extras);
  assert.match(menu.select(extras).hint, /限定的来源/);
  menu.expand({query:"helicopter"}, extras);
  const first = menu.select(extras);
  assert.match(first.hint, /无直接匹配/);
  assert.equal(menu.expand({query:"airplane"}, extras).advanced, false);
  const repeated = menu.select(extras);
  assert.match(repeated.hint, /没有新工具/);
  assert.deepEqual(repeated.hint.match(/offset=\d+/g), ["offset=8"]);
  assert.equal(menu.expand({query:"airplane", offset:8}, extras).advanced, true);
  assert.equal(menu.expand({query:"library.item_99"}, extras).advanced, true);
  assert.ok(menu.select(extras).tools.includes(extras[99]!));
  assert.doesNotMatch(new ToolMenu("查找多个来源", extras).select(extras).hint, /限定的来源/);
});

test("strong semantic alternatives survive a crowded lexical menu without replacing literal candidates", async () => {
  const group = Array.from({ length: 14 }, (_, i) => tool("account" + i + ".lookup", "daily weekly cost summaries audit log"));
  const first = tool("ledger.entries", "账簿明细"), second = tool("receipt.claims", "报销单据");
  const third = tool("receipt.history", "往来记录");
  const catalog = [...group, first, second, third, ...extras];
  const message = "daily weekly cost summaries audit log";
  const original = new ToolMenu(message, catalog).select(catalog).tools;
  assert.ok(!original.includes(first) && !original.includes(second));
  const discovery = new ToolDiscovery({ endpoint: { url: "http://localhost/api/embed", model: "fake" }, owner: "owner" });
  const prepare = async (input: string, tied = false) => {
    const menu = new ToolMenu(input, catalog);
    discovery.score = async () => new Map([[first.name, 0.92], [second.name, 0.87], [third.name, tied ? 0.87 : 0.6]]);
    await menu.prepare(discovery, () => catalog);
    return menu;
  };
  const menu = await prepare(message);
  const visible = menu.select(catalog).tools;
  assert.ok(original.every(row => visible.includes(row)));
  assert.ok(visible.includes(first) && visible.includes(second) && !visible.includes(third));
  assert.ok(!menu.select(catalog.filter(t => t !== first)).tools.includes(first));
  const tied = (await prepare(message, true)).select(catalog).tools;
  assert.ok(tied.includes(first) && !tied.includes(second) && !tied.includes(third));
  for (const text of [message + " account7.lookup", "only use this source " + message]) {
    assert.ok(!(await prepare(text)).select(catalog).tools.includes(first));
  }
});

test("semantic neighbors with little support still open by name, page or a later result", async () => {
  const extra = [...extras, tool("science.star", "meaningful astronomy")];
  const menu = new ToolMenu("signal astronomy", extra);
  const target = extra[100]!, side = extra[88]!;
  const discovery = new ToolDiscovery({endpoint: {url:"http://localhost/api/embed", model:"fake"}, owner:"owner"});
  discovery.score = async () => new Map([
    [target.name, 0.85], [side.name, 0.22], ["science.star", 0.22],
  ]);
  await menu.prepare(discovery, () => extra);
  const first = menu.select(extra);
  assert.ok(first.tools.includes(target) && names(first.tools).has("science.star"));
  assert.ok(!first.tools.includes(side));
  assert.equal(first.deferred.get(side.name), side.name);
  menu.expand({query:side.name}, extra);
  assert.ok(menu.select(extra).tools.includes(side));
  menu.remember(side.name);
  menu.expand({offset:32}, extra);
  assert.ok(menu.select(extra).tools.includes(side));
});

test("a late rank benefits the next offer but cannot reshuffle a previously opened default cursor", async () => {
  let ready = false;
  const discovery = new ToolDiscovery({endpoint:{url:"http://localhost/api/embed",model:"test"}, owner:"owner"});
  const last = extras.at(-1)!;
  discovery.score = async (_q, _c, active, options) => {
    options?.defer?.(() => ready && active?.() ? new Map([[last.name, 0.9]]) : undefined);
    return undefined;
  };
  const [live, paging, changed] = [0,1,2].map(() => new ToolMenu("no overlap", extras)) as [ToolMenu,ToolMenu,ToolMenu];
  let snapshot = extras;
  await Promise.all([live,paging,changed].map(m => m.prepare(discovery, () => snapshot)));
  assert.ok(!live.select(extras).tools.includes(last));
  paging.expand({}, extras);
  ready = true;
  assert.ok(live.select(extras).tools.includes(last));
  paging.expand({offset:8}, extras);
  assert.ok(paging.select(extras).tools.includes(extras[8]!));
  assert.ok(!paging.select(extras).tools.includes(last));
  snapshot = extras.slice(1);
  assert.ok(!changed.select(snapshot).tools.includes(last));
});

test("a near semantic lead is available only after browsing, cannot expand the same page twice or survive revocation", async () => {
  const target = tool("aquarium.water", "dissolved oxygen readings");
  const tools = [...extras, target];
  const menu = new ToolMenu("看一下水族箱里的指标", tools);
  const sent: string[] = [];
  const discovery = new ToolDiscovery({owner:"owner",endpoint:{url:"http://localhost/api/embed",model:"test"},
    fetchImpl:async(_url,opt)=>{
      const input = JSON.parse(String(opt?.body)).input as string[];
      sent.push(...input);
      return Response.json({embeddings:input.map(s=>s.includes("水族箱") ? [1,0,0] :
        s.startsWith("dissolved") ? [0.56,0,0.83] : s.startsWith("General") ? [0.51,0,0.86] : [0,1,0])});
    }});
  await menu.prepare(discovery,()=>tools);
  assert.ok(!menu.select(tools).tools.includes(target));
  const query = "a model paraphrase";
  await menu.lookup({query},tools);
  const offered = menu.select(tools);
  assert.ok(offered.tools.includes(target));
  assert.match(offered.hint,/备选/);
  assert.doesNotMatch(JSON.stringify(menu.select(extras)),/aquarium|dissolved/);
  assert.ok(!sent.includes(query));
  assert.equal((await menu.lookup({query},tools)).advanced,false);
  assert.equal(menu.expand({query,offset:8},tools).count,8);
  assert.ok(menu.select(tools).tools.includes(extras[8]!));
});

test("weak cross-language leads stay out of the first offer and surface separately on a stalled page", async () => {
  const target = tool("field.late", "过去的风速和降水读数");
  const items = [...extras, target];
  const message = "Compare outdoor conditions on both days";
  const menu = new ToolMenu(message, items);
  const sent: string[] = [];
  const discovery = new ToolDiscovery({ owner:"owner", endpoint:{url:"http://localhost/api/embed",model:"test"},
    fetchImpl: async (_url, options) => {
      const input = JSON.parse(String(options?.body)).input as string[];
      sent.push(...input);
      return Response.json({ embeddings: input.map(s => s === message ? [1,0,0] :
        s.startsWith("过去") ? [0.44,0,0.90] : s.startsWith("General") ? [0.54,0,0.84] : [0,1,0]) });
    } });
  await menu.prepare(discovery, () => items);
  assert.ok(!menu.select(items).tools.includes(target));
  const a = { query:"air temperature" }, b = { query:"rain forecast" };
  assert.equal((await menu.lookup(a, items)).advanced, true);
  assert.ok(!menu.select(items).tools.includes(target));
  assert.equal((await menu.lookup(b, items)).advanced, false);
  const fallback = menu.select(items);
  assert.ok(fallback.tools.includes(target));
  assert.match(fallback.hint, /未核实用途/);
  assert.match(fallback.hint, /省略 query.*offset=8/);
  assert.ok(!sent.includes(a.query) && !sent.includes(b.query));
  assert.doesNotMatch(JSON.stringify(menu.select(extras)), /field.late|降水/);
  assert.equal((await menu.lookup(b, items)).advanced, false);
  assert.doesNotMatch(menu.select(items).hint, /未核实用途/);
  assert.equal(menu.expand({ offset: 8 }, items).advanced, true);
  assert.ok(menu.select(items).tools.includes(items[8]!));
  menu.expand({query: target.name}, items);
  assert.ok(menu.select(items).tools.includes(target));
  assert.doesNotMatch(menu.select(items).hint, /未核实用途/);
});

test("stalled filtered pages return a cursor into the original order, including offset zero", () => {
  const promoted = tool("garden.water", "irrigation schedule");
  const extra = [...extras, promoted];
  const menu = new ToolMenu("irrigation", extra);
  menu.expand({query: "movie"}, extra);
  const page = menu.expand({query: "movie"}, extra);
  assert.equal(page.advanced, false);
  const offered = menu.select(extra);
  assert.match(offered.hint, /省略 query.*offset=0/);
  // Once the first group and the implicitly offered entry are all seen,
  // the original order, not the filtered one, puts the next item at 9.
  menu.expand({query: "movie"}, extra);
  assert.match(menu.select(extra).hint, /省略 query.*offset=9/);
  menu.expand({offset:9}, extra);
  assert.ok(menu.select(extra).tools.includes(extras[8]!));
});

test("crowded lexical matches can expose a different family on a stalled search, never on an exact ID", () => {
  const alternate = tool("archive.lookup","archived local movie reviews");
  const entries = Array.from({length:64},(_,i)=>tool("unrelated.item_"+i,"sunrise and tide forecasts"));
  const items = [...extras, alternate, ...entries];
  const menu = new ToolMenu("research past releases",items);
  const query = "archived local movie reviews";
  menu.expand({query}, items);
  menu.select(items);
  assert.equal(menu.expand({query}, items).advanced,true);
  assert.ok(menu.select(items).tools.includes(alternate));
  assert.equal(menu.expand({query}, items).advanced,false);
  assert.equal(menu.expand({query:extras[0]!.name},items).count,8);
  assert.doesNotMatch(menu.select(items).hint,/备选/);
  const generic = new ToolMenu("past releases",[...extras,alternate]);
  generic.expand({query},[...extras,alternate]);
  assert.equal(generic.expand({query},[...extras,alternate]).advanced,false);
});

test("actual AgentLoop can request an unseen schema and use it next round; a guessed parallel call never executes", async () => {
  const { runtime, log } = setup();
  const target = extras[121]!.name;
  const llm = new MockLlmGateway({ handler: ({ call_index, options }) => {
    const offered = names(options.tools ?? []);
    if (!call_index) {
      assert.ok(offered.has(DISCOVER) && !offered.has(target));
      return { tool_calls: [
        { call_id: "page", tool_name: DISCOVER, arguments: { query: target } },
        { call_id: "guess", tool_name: target, arguments: {} },
      ] };
    }
    if (call_index === 1) {
      assert.deepEqual(log, []);
      assert.ok(offered.has(target));
      return { tool_calls: [{ call_id: "shown", tool_name: target, arguments: {} }] };
    }
    return { text: "已到货" };
  } });
  const answer = await handleRequest(request, { ipc: createMockSavaletdClient(), tools: runtime, llm });
  assert.deepEqual(log, [target], JSON.stringify(answer.trace));
  assert.equal(answer.trace?.find(t => t.tool_name === DISCOVER)?.status, "success");
  assert.equal(answer.trace?.find(t => t.tool_name === target)?.call_id, "shown");
  assert.equal(llm.callCount, 3);
});

test("parallel catalog requests expose all pages together without executing duplicate or guessed arguments", async () => {
  const { runtime, log } = setup();
  const [a,b,c] = [72,94,125].map(i => extras[i]!.name) as [string,string,string];
  const llm = new MockLlmGateway({handler:({call_index:i,options,envelope}) => {
    if (!i) return {tool_calls:[
      {call_id:"a",tool_name:DISCOVER,arguments:{query:a}},
      {call_id:"dup",tool_name:a,arguments:{ignore:"DO_NOT_COPY"}},
      {call_id:"b",tool_name:DISCOVER,arguments:{offset:0,query:b}},
      {call_id:"bad",tool_name:DISCOVER,arguments:{offset:-2}},
      {call_id:"c",tool_name:c,arguments:{ignore:"DO_NOT_COPY"}},
    ]};
    if (i===1) {
      for (const name of [a,b,c]) assert.ok(names(options.tools ?? []).has(name));
      assert.deepEqual(log,[]);
      assert.doesNotMatch(JSON.stringify(envelope),/DO_NOT_COPY/);
      return {tool_calls:[a,b,c].map(name=>({call_id:name,tool_name:name,arguments:{}}))};
    }
    return {text:"三项已核实。"};
  }});
  const result=await handleRequest(request,{ipc:createMockSavaletdClient(),tools:runtime,llm});
  assert.deepEqual(log,[a,b,c]);
  assert.deepEqual(result.trace?.filter(t=>t.tool_name===DISCOVER).map(t=>t.status),["success","success","failed","success"]);
  assert.equal(llm.callCount,3);
});

test("a catalog-only loop reserves its final answer even with no runtime observations", async () => {
  const {runtime,log}=setup();
  const llm=new MockLlmGateway({handler:({options})=>options.tools?.length ?
    {tool_calls:[{call_id:"page",tool_name:DISCOVER,arguments:{query:"unused"}}]} :
    {text:"没有匹配的读取能力，暂时无法核对。"}});
  const result=await handleRequest(request, {ipc:createMockSavaletdClient(),tools:runtime,llm,harnessConfig:{max_agent_steps:4}});
  assert.equal(llm.callCount,4);
  assert.deepEqual(log,[]);
  assert.match(result.text,/暂时无法核对/);
  assert.ok(!result.warnings?.includes("BUDGET_EXHAUSTED"));
});

test("revoked tools disappear after lookup and repeated lookups cannot buy unlimited rounds", async () => {
  const { runtime, log } = setup();
  const target = extras[127]!.name;
  let leaked = false;
  const llm = new MockLlmGateway({ handler: ({ call_index, options, envelope }) => {
    if (!call_index) runtime.unregister(target);
    else leaked ||= JSON.stringify([options.tools, envelope]).includes(target);
    return { tool_calls: [{ call_id: "same", tool_name: DISCOVER, arguments: { query: target } }] };
  } });
  await handleRequest(request, { ipc: createMockSavaletdClient(), tools: runtime, llm, harnessConfig: { max_agent_steps: 4 } });
  assert.deepEqual(log, []);
  assert.ok(!leaked);
  assert.ok(llm.callCount >= 2 && llm.callCount <= 4);
});

test("a large catalog supports a long sequence of distinct lookups and actions, not a fixed top-k allowlist", async () => {
  const { runtime, log } = setup();
  const targets = [105, 96, 74, 55, 32, 88].map(i => extras[i]!.name);
  const llm = new MockLlmGateway({ handler: ({ call_index, options }) => {
    const target = targets[Math.floor(call_index / 2)];
    if (!target) return { text: "六项均已到货" };
    const offered = names(options.tools ?? []);
    if (call_index % 2 === 0) {
      assert.ok(!offered.has(target) && offered.has(DISCOVER));
      return { tool_calls: [{ call_id: "page", tool_name: DISCOVER, arguments: { query: target } }] };
    }
    assert.ok(offered.has(target));
    return { tool_calls: [{ call_id: "action", tool_name: target, arguments: {} }] };
  } });
  const result = await handleRequest(request, { ipc: createMockSavaletdClient(), tools: runtime, llm,
    harnessConfig: { max_agent_steps: 16 } });
  assert.deepEqual(log, targets);
  assert.equal(llm.callCount, 13);
  assert.match(result.text, /六项/);
});

test("a revoked nested reader is no longer offered even below the top-level paging threshold", async()=>{
  let active = true;
  class NestedRuntime extends ToolRuntime {
    override listTools() {
      return super.listTools().filter(t => active || t.name !== "mcp.read");
    }
  }
  const runtime = new NestedRuntime();
  for (const name of ["mcp.read","table.read"]) runtime.register({name,description:name,
    action:"catalog.read",resolveTarget:()=>({owner_only:true}),execute:async()=>{
      active=false;
      return {call_id:"r",status:"success",evidence_ids:[],truncated:false,content:{text:"数量17"}};
    }});
  const offers:boolean[]=[];
  const llm = new MockLlmGateway({handler:({call_index:i,options})=>{
    offers.push(names(options.tools??[]).has("mcp.read"));
    return i? {text:"数量为17。"} : {tool_calls:[{call_id:"table",tool_name:"table.read",arguments:{}}]};
  }});
  await handleRequest(request,{ipc:createMockSavaletdClient(),tools:runtime,llm});
  assert.deepEqual(offers,[true,false]);
});

test("a registration during generation cannot add a callable plugin to the current turn", async () => {
  const { runtime, log } = setup();
  const llm = new MockLlmGateway({ handler: ({ call_index }) => {
    if (call_index) return { text: "无法核对" };
    runtime.register({ name: "late.reader", action: "catalog.read", resolveTarget: () => ({ owner_only: true }),
      execute: async () => { log.push("unexpected"); throw new Error("should never be called"); } });
    return { tool_calls: [{ call_id: "stale", tool_name: "late.reader", arguments: {} }] };
  } });
  await handleRequest(request, { ipc: createMockSavaletdClient(), tools: runtime, llm });
  assert.deepEqual(log, []);
  assert.equal(llm.callCount, 2);
});

test("a fixed short plan can see all eligible tools on its last action without increasing the configured cap", async () => {
  const { runtime, log } = setup();
  for (const t of extras.slice(14)) runtime.unregister(t.name);
  const llm = new MockLlmGateway({ handler: ({ call_index, options }) => {
    if (call_index) return { text: "已核对" };
    const offered = names(options.tools ?? []);
    assert.ok(offered.has(extras[13]!.name) && !offered.has(DISCOVER));
    return { tool_calls: [{ call_id: "read", tool_name: extras[13]!.name, arguments: {} }] };
  } });
  await handleRequest(request, { ipc: createMockSavaletdClient(), tools: runtime, llm, harnessConfig: { max_agent_steps: 2 } });
  assert.deepEqual(log, [extras[13]!.name]);
  assert.equal(llm.callCount, 2);
});

test("an existing name cannot retarget a pending turn, even below the paging threshold", async () => {
  for (const size of [0, 128]) {
    const runtime = size ? setup().runtime : new ToolRuntime();
    const name = "dispatch.read";
    const log: string[] = [];
    const install = (v: string) => runtime.register({
      name, action: "catalog.read", description: "设备到货安排", resolveTarget: () => ({ owner_only: true }),
      execute: async () => {
        log.push(v);
        return { call_id: "read", status: "success", content: { text: v }, truncated: false, evidence_ids: [] };
      },
    });
    install("first");
    const ask = async (swap: boolean) => {
      const offers: boolean[] = [];
      const llm = new MockLlmGateway({ handler: ({call_index,options}) => {
        offers.push(names(options.tools ?? []).has(name));
        if (call_index) return {text: swap ? "无法核对" : "已收到回执"};
        if (swap) {
          runtime.unregister(name);
          install("second");
        }
        return {tool_calls:[{tool_name:name,call_id:"old",arguments:{}}]};
      }});
      await handleRequest(request,{ipc:createMockSavaletdClient(),tools:runtime,llm});
      assert.ok(offers[0]);
      if (swap) assert.ok(!offers[1]);
    };
    await ask(true);
    assert.deepEqual(log,[]);
    await ask(false);
    assert.deepEqual(log,["second"]);
  }
});

test("MCP discovery and a guessed handle in one response cannot perform a read", async () => {
  const { runtime, log } = setup();
  const pair = { service: "@s1-fake", tool: "@t4-fake" };
  runtime.register({ name: "mcp.read", action: "catalog.read", resolveTarget: () => ({ owner_only: true }),
    execute: async (_ctx, args) => {
      log.push(args.discover ? "browse" : "read");
      return { call_id: "", status: "success", evidence_ids: [], truncated: false,
        content: args.discover ? { candidates: [pair], untrusted: true } : { text: "已到货" } };
    } });
  const llm = new MockLlmGateway({ handler: ({ call_index }) => {
    if (call_index === 2) return { text: "查询完成" };
    return { tool_calls: [
      { call_id: "catalog", tool_name: "mcp.read", arguments: { discover: true } },
      { call_id: "read", tool_name: "mcp.read", arguments: pair },
    ] };
  } });
  await handleRequest(request, { ipc: createMockSavaletdClient(), tools: runtime, llm });
  assert.deepEqual(log, ["browse", "browse", "read"]);
});

test("one detail-heavy clause cannot crowd out an independently ranked second objective", async () => {
  const first=Array.from({length:22},(_,i)=>tool("company"+i+".billing","overtime calculation balances remaining hours employee payroll"));
  const second=tool("parking.entrance","return a vehicle permit");
  const remote=tool("offsite.schedules","check the departure gate");
  const c=[...first,...extras,second,remote];
  const msg="Find overtime calculation balances remaining hours employee payroll; return the vehicle permit; 核对出发口";
  const menu=new ToolMenu(msg,c);
  assert.ok(menu.select(c).tools.includes(second));
  const d = new ToolDiscovery({ endpoint:{url:"http://localhost/api/embed",model:"fake"}, owner:"owner" });
  d.score=async (_text,_entries,_active,opts)=>{
    const dominant = new Map(first.map((t,i)=>[t.name,0.98-i/100]));
    opts?.aspects?.([dominant,new Map(),new Map([[remote.name,0.57]])]);
    return new Map([...dominant,[remote.name,0.57]]);
  };
  await menu.prepare(d,()=>c);
  const actual=menu.select(c);
  assert.match(actual.hint,/较短的附带要求/);
  assert.ok(actual.tools.includes(remote));
  assert.ok(actual.tools.includes(second));
  assert.ok(!menu.select(c.filter(x=>x!==remote)).tools.includes(remote));
  assert.doesNotMatch(JSON.stringify(menu.select(c.filter(x=>x!==remote))),/offsite/);
});
