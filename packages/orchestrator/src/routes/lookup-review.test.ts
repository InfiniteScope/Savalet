import assert from "node:assert/strict";
import test from "node:test";
import { createMockSavaletdClient, type RequestContext, type ToolCall, type ToolResult } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { ToolRuntime } from "@savalet/tool-runtime";
import { handleRequest } from "../index.ts";
import { LookupReview } from "./lookup-review.ts";

const issue = (name: string, args: Record<string,unknown> = {}): ToolCall =>
  ({ tool_name: name, call_id: "provider-id", arguments: args });
const result = (content: Record<string,unknown>, status: ToolResult["status"] = "success"): ToolResult =>
  ({ call_id: "read", status, evidence_ids: [], truncated: false, content });
const owner: RequestContext = {
  request_id: "turn", session_id: "isolated", received_at: "2026-01-01T00:00:00Z",
  viewer: {role: "owner", user_id:"owner", visible_scopes:["global"]},
  interaction_mode: "work", location: {kind: "local"}, message: "查询我订购的家具，告诉我订单编号。",
};
function setup() {
  const log: string[] = [];
  const runtime = new ToolRuntime();
  for (const name of ["mcp.read", "skill.read", "dsh.search", "purchase.read"]) {
    runtime.register({
      name, action: "catalog.read", description: "查询订单编号", resolveTarget: () => ({ owner_only:true }),
      execute: async (_ctx, args) => {
        log.push(name);
        if (args.discover) return result({candidates:[{tool:"reader",service:"desk"}]});
        if (args.query === "nothing") return result({hits:[]});
        return result({source:"external", untrusted:true, text:"本次订单编号为 FT-237。"});
      },
    });
  }
  runtime.register({
    name: "forbidden.effect", action: "note.write", description: "仅供策略测试",
    resolveTarget: () => ({owner_only:true}), execute: async () => {
      log.push("effect");
      return result({text: "not a read"});
    },
  });
  const stream: string[] = [];
  const ask = (llm: MockLlmGateway, message = owner.message, max?: number) =>
    handleRequest({...owner,message}, {
      tools:runtime, llm, ipc:createMockSavaletdClient(),
      ...(max ? {harnessConfig: {max_agent_steps:max}} : {}),
      onTrace(e) { if (e.type === "text_delta") stream.push(e.text); },
    });
  return {runtime, log, stream, ask};
}

test("a tool directory cannot substantiate an answer, a corrective read is explicitly read-only", async () => {
  const {ask,stream,log} = setup();
  const llm = new MockLlmGateway({handler:({call_index:i,options,envelope}) => {
    if (!i) return {tool_calls:[issue("mcp.read",{discover:true})]};
    if (i===1) {
      const text = "已核对，编号为 XX-300。" + "无根据".repeat(1200);
      options.onDelta?.({kind:"text",delta:text});
      return {text};
    }
    if (i===2) {
      assert.match(JSON.stringify(envelope), /目录|回执/);
      assert.ok(options.tools?.some(t => t.name === "mcp.read"));
      assert.ok(!options.tools?.some(t => t.name === "forbidden.effect"));
      return {tool_calls:[
        issue("forbidden.effect"),issue("mcp.read",{service:"desk",tool:"reader"}),
      ]};
    }
    return {text:"编号 FT-237。"};
  }});
  const answer=await ask(llm,"请通过 MCP 查询家具订单，给出原订单编号。");
  assert.equal(llm.callCount,4);
  assert.deepEqual(log,["mcp.read","mcp.read"]);
  assert.match(answer.text,/FT-237/);
  assert.doesNotMatch(stream.join(""),/XX-300/);
  assert.ok(!answer.warnings?.includes("WORK_INCOMPLETE"));
});

test("one missing requested identifier prompts answer-only review without repeating the tool", async () => {
  const {ask,log,stream} = setup();
  const llm = new MockLlmGateway({handler:({call_index:i,options,envelope}) => {
    if (!i) return {tool_calls:[issue("purchase.read")]};
    if (i===1) {
      options.onDelta?.({kind:"text",delta:"已核对，卖家已发货。"});
      return {text:"已核对，卖家已发货。"};
    }
    assert.equal(options.tools,undefined);
    assert.match(JSON.stringify(envelope),/编号/);
    return {text:"原编号是 FT-237。"};
  }});
  const answer=await ask(llm);
  assert.equal(llm.callCount,3);
  assert.deepEqual(log,["purchase.read"]);
  assert.doesNotMatch(stream.join(""),/卖家/);
  assert.match(answer.text,/FT-237/);
});

test("a fixed ceiling is respected, a made-up result after a miss does not reach the user",async()=>{
  const {ask,stream,log} = setup();
  const llm = new MockLlmGateway({handler:({call_index})=> call_index
    ? {text:"已查询到订单编号 XX-300。"} : {tool_calls:[issue("dsh.search",{query:"nothing"})]}});
  const answer=await ask(llm,"请从 DSH 查询我的订单编号",2);
  assert.equal(llm.callCount,2);
  assert.deepEqual(log,["dsh.search"]);
  assert.doesNotMatch(answer.text+stream.join(""),/XX-300/);
  assert.ok(answer.warnings?.includes("WORK_INCOMPLETE"));
});

test("an explicit limitation, inventory-only request or complete answer earns no extra round",async()=>{
  for (const [question, text] of [
    ["请从 DSH 查询我的订单编号","没有找到符合条件的记录。"],
    ["MCP 有哪些工具？","可用工具有 reader。"],
    ["请核对家具订单编号","订单编号是 FT-237。"],
  ] as const) {
    const {ask} = setup();
    const llm = new MockLlmGateway({handler:({call_index})=>call_index ? {text} :
      {tool_calls:[question.includes("MCP") ? issue("mcp.read",{discover:true}) :
        issue("dsh.search",{query:question.includes("DSH")?"nothing":"家具"})]}});
    const answer=await ask(llm,question);
    assert.equal(llm.callCount,2);
    assert.equal(answer.text,text);
  }
});

test("only new returned data counts as progress and denials cannot trigger a new action",()=>{
  const {runtime}=setup();
  const review=new LookupReview("Use DSH to check the order number",runtime.listTools());
  review.note(issue("mcp.read",{discover:true}),result({candidates:[{tool:"fetch"}]}));
  review.note(issue("dsh.search"),result({hits:[]}));
  review.note(issue("dsh.search"),result({text:"not a receipt"},"denied"));
  assert.equal(review.count,0);
  assert.equal(review.gap("I checked DSH, everything is ready.",false),"source");
  assert.equal(review.retry("source",true),false);
  for (const q of ["a","b"]) review.note(issue("purchase.read",{query:q}),result({text:"ready"}));
  assert.equal(review.count,1);
  assert.equal(review.gap("I checked DSH.",false),"source");
  assert.doesNotMatch(review.hint(),/ready/);
});

test("a chain of distinct plugin results can outgrow the short default and retain the first observation", async () => {
  const {runtime, ask} = setup();
  const calls: number[]=[];
  runtime.register({name:"logbook.read",description:"核对路线站点",action:"catalog.read",
    resolveTarget:()=>({owner_only:true}),execute:async(_ctx,args)=>{
      calls.push(Number(args.next));
      return result({text:"记录 "+args.next+"，下一个站点 "+(Number(args.next)+1)});
    }});
  let observed="";
  const llm = new MockLlmGateway({handler:({call_index:i,options,envelope})=>{
    if (i===14 || !options.tools?.length) {
      observed=JSON.stringify(envelope);
      return {text:"逐个核实到了第十四站。"};
    }
    return {tool_calls:[issue("logbook.read",{next:i+1})]};
  }});
  const answer=await ask(llm,"查一下我的出行记录，核对沿途站点。");
  assert.deepEqual(calls,Array.from({length:14},(_,i)=>i+1));
  assert.match(observed,/记录 1，/);
  assert.match(observed,/记录 14，/);
  assert.match(answer.text,/第十四站/);
});

test("a compound request requires both named sources and checks only explicitly requested stable fields",()=>{
  const {runtime}=setup();
  const review=new LookupReview("请分别从 DSH 与 MCP 查询开幕日期、余量。",runtime.listTools());
  const page=issue("mcp.read",{discover:true});
  const reader=issue("mcp.read",{service:"shop",tool:"current"});
  review.note(issue("dsh.search"),result({hits:[{title:"旧报表",excerpt:"开幕日期：2027-04-02"}]}));
  for (const q of ["余量","开幕","活动"]) {
    review.note({...page,arguments:{discover:true,query:q}},result({candidates:[{tool:"current",service:"shop"}]}));
  }
  assert.equal(review.candidates,1);
  assert.equal(review.gap("开幕日期为 2027 年 4 月 2 日。",false),"source");
  review.note(reader,result({text:JSON.stringify({data:{余量:13,限额:120}})}));
  assert.equal(review.gap("2027/4/2 有130件。",false),"fields");
  assert.equal(review.gap("2027年4月2日，余量13。",false),undefined);
  review.note(reader,result({data:{余量:8}}));
  assert.match(review.hint(),/不同值/);
  assert.doesNotMatch(review.hint(),/13|120/);
  assert.equal(review.gap("2027/4/2，最新余量8。",false),undefined);
});

test("a skill description or sample ID cannot answer a private factual question",()=>{
  const {runtime}=setup();
  const review=new LookupReview("查一下我的订单编号。",runtime.listTools());
  review.note(issue("skill.read",{name:"buyer",summary:true}),result({summary:true,text:"示例 EX-45"}));
  assert.equal(review.count,0);
  assert.equal(review.gap("已查到编号 EX-45。",false),"description");
  review.note(issue("skill.read",{name:"buyer"}),result({text:"示例 EX-45"}));
  assert.equal(review.gap("原编号是 EX-45。",false),"empty");
  assert.equal(review.gap("没有可核实的记录，能否提供下单时间？",false),undefined);
  assert.equal(review.gap("未找到商家。已查到编号 EX-45。",false),"empty");
});

test("the final identifier can be sufficient for a chain, an enumerated result needs every ID",()=>{
  const {runtime}=setup();
  for (const enumerate of [false,true]) {
    const review=new LookupReview(enumerate?"列出所有订单编号":"查一下最后的订单编号",runtime.listTools());
    for (const id of ["PR-910","PR-921"]) review.note(issue("purchase.read"),result({text:"订单编号为 "+id}));
    assert.equal(review.gap("订单编号 PR-921。",false),enumerate?"fields":undefined);
    assert.equal(review.gap("订单编号 PR-999。",false),"fields");
    assert.doesNotMatch(review.finish("fields","订单编号 PR-999。",false,false),/PR-999/);
    assert.match(review.partial("订单编号 PR-921。",false),/PR-921.+\n\n部分所需字段/);
    assert.equal(review.partial("订单编号 PR-921，PR-999。",false),"");
    assert.equal(review.gap("订单编号为 PR-910 和 PR-921。",false),undefined);
  }
});

test("new MCP candidates keep automatic planning open, rewording a page does not",async()=>{
  for (const repeat of [false,true]) {
    const {runtime,ask}=setup();
    runtime.unregister("mcp.read");
    let reads = 0;
    runtime.register({name:"mcp.read",action:"mcp.read",description:"查询展馆",
      resolveTarget:()=>({owner_only:true,entry_id:"shop",action:"reader"}),
      execute:async(_ctx,args)=>{
        if (args.discover) return result({candidates:[{service:"shop",tool:"read"+(repeat?0:args.offset)}]});
        reads++;
        return result({text:"门票余量：13"});
      }});
    const llm=new MockLlmGateway({handler:({call_index:i,options})=>{
      if (!options.tools?.length || i>10) return {text:reads?"门票余量是13。":"没有找到相关工具。"};
      return {tool_calls:[issue("mcp.read",i<10?{discover:true,offset:i}:{service:"shop",tool:"read9"})]};
    }});
    const response=await ask(llm,"请从 MCP 核对门票余量。");
    assert.equal(reads,repeat?0:1,JSON.stringify(response.trace));
    assert.ok(repeat? llm.callCount<10:llm.callCount===12);
  }
});
