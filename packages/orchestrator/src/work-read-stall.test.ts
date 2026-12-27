import assert from "node:assert/strict";
import test from "node:test";
import { createMockSavaletdClient, type RequestContext, type ToolCall, type ToolResult } from "@savalet/contracts";
import { MockLlmGateway, type MockGatewayHandler } from "@savalet/llm-gateway";
import { ToolRuntime } from "@savalet/tool-runtime";
import { handleRequest } from "./index.ts";

const workspace_id = "ws_museum";
const message = "按顺序读取 spring.md 和 autumn.md，只有两份资料一致才修改 board.md 的开馆日期，保留其他内容。";
const files = new Map([["spring.md","周五"],["autumn.md","周五"],["board.md","开馆日期：周二\n闭馆日期：周二"]]);
const read = (rel_path:string, extra = {}):ToolCall => ({
  tool_name:"workspace.read_file",call_id:rel_path,arguments:{workspace_id,rel_path,...extra},
});
const bundle = [...files.keys()].map(path=>read(path));
const patch = (extra = {}):ToolCall => ({
  tool_name:"local_notes.patch",call_id:"patch",
  arguments:{workspace_id,rel_path:"board.md",target_text:"开馆日期：周二",replacement_text:"开馆日期：周五",...extra},
});

async function run(handler: MockGatewayHandler, request=message, change?:(call:ToolCall,result:ToolResult)=>void) {
  const seen:ToolCall[]=[];
  const llm = new MockLlmGateway({handler});
  const tools = new class extends ToolRuntime {
    override async invoke(_ctx:RequestContext,call:ToolCall):Promise<ToolResult> {
      seen.push(call);
      const rel_path=String(call.arguments.rel_path);
      const content=files.get(rel_path) ?? "另有说明";
      const lines=content.split("\n").length;
      const reading=call.tool_name==="workspace.read_file";
      const result:ToolResult={call_id:call.call_id,status:reading?"success":"pending_approval",evidence_ids:[],truncated:false,
        content:reading ? {workspace_id,rel_path,start_line:1,end_line:lines,total_lines:lines,content,content_version:"a"} : {}};
      change?.(call,result);
      return result;
    }
  }();
  for (const name of ["workspace.read_file","workspace.list_files","changes.recent","local_notes.patch"]) {
    tools.register({name,action:"note.write",description:name,resolveTarget:()=>({scope:"ws:museum"}),
      execute:async()=>{throw new Error("unexpected");}});
  }
  const result=await handleRequest({
    request_id:"test",session_id:"mock",received_at:"2026-12-01T12:00:00Z",message:request,
    viewer:{role:"owner",user_id:"owner",visible_scopes:["ws:museum"]},
    interaction_mode:"work",location:{kind:"local",workspace_id},
  },{llm,tools,ipc:createMockSavaletdClient(),controlledFileReview:true,
    workCheckpoint:{done:[],seen:[],verified:()=>false,onRead(){}}});
  return {result,seen,llm};
}

test("a normal ordered review still goes straight from the read to the requested proposal",async()=>{
  const {llm,seen,result}=await run(({call_index:i})=>({tool_calls:i ? [patch()] : bundle}));
  assert.equal(llm.callCount,2);
  assert.ok(llm.calls.every(c=>c.options.tools?.some(tool=>tool.name==="workspace.read_file")));
  assert.deepEqual(seen,[...bundle,patch()]);
  assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
});

test("a conditional edit needs a separate visible approval source before an optional diff", async () => {
  const request="请核对日期变更是否生效，若批准，同时改 board.md 和 autumn.md，保留格式。未批准不要改。";
  for (const status of ["已批准","未批准","不清楚","缺页","同批","批准：否","请批准","批准已撤销","批准后再实施","复读失败"]) {
    const ask="尚不能核实，请确认。";
    const {llm, seen, result}=await run(({call_index:i})=>{
      if (!i) return {tool_calls:status==="同批" ? [read("decision.md"),patch()] : [read("decision.md")]};
      if (status==="复读失败" && i===1) return {tool_calls:[read("decision.md",{start_line:1})]};
      return i===(status==="复读失败" ? 2 : 1) && status!=="同批" ? {tool_calls:[patch()]} : {text:ask};
    }, request, (call,reply)=>{
      if (call.arguments.rel_path==="decision.md") {
        reply.content.content=["同批","缺页","复读失败"].includes(status) ? "已批准" : status;
        if (status==="复读失败" && call.arguments.start_line) reply.status="failed";
        if(status==="缺页") reply.truncated=true;
      }
    });
    assert.ok(!llm.calls[0]!.options.tools?.some(t=>t.name==="local_notes.patch"));
    assert.equal(seen.some(call=>call.tool_name==="local_notes.patch"),status==="已批准",status);
    assert.equal(result.warnings.includes("APPROVAL_REQUIRED"),status==="已批准",status);
    if(status!=="已批准") assert.equal(result.text,ask);
  }
});

test("a named source folder guides discovery without reading siblings or authorizing them", async () => {
  const request="请核实 notices 的决定是否生效，若批准，同时改 notices/web.txt 和 notices/app.txt，保留格式。没批准先别改。";
  const list = { tool_name:"workspace.list_files",call_id:"list",arguments:{workspace_id,rel_dir:"notices"} };
  const edit = patch({rel_path:"notices/app.txt",target_text:"周二",replacement_text:"周四"});
  const {llm,seen,result}=await run(({call_index:i}) => ({tool_calls:[
    [read("unrelated/sign.txt")], [list], [read("notices/sign.txt")], [edit],
  ][i] ?? []}),request,(call,reply)=>{
    if(call.tool_name==="workspace.list_files") {
      reply.status="success";
      reply.content={workspace_id,rel_dir:"notices",entries:[
        "notices/app.txt","notices/web.txt","notices/sign.txt","unrelated/sign.txt",
        "notices/deeper/other.txt","notices/../foreign.txt","notices/.env",
      ].map(rel_path=>({kind:"file",rel_path}))};
    } else if (call.tool_name==="workspace.read_file") {
      reply.content.content=String(call.arguments.rel_path).endsWith("sign.txt") ? "已批准延期" : "周二";
    }
  });
  assert.equal(llm.callCount,4);
  const first=llm.calls[0]!.envelope.dynamic_suffix.join("\n");
  assert.match(first,/workspace\.list_files.*"rel_dir":"notices"/);
  assert.ok(!llm.calls[1]!.options.tools?.some(t=>t.name==="local_notes.patch"));
  const hint=llm.calls[2]!.envelope.dynamic_suffix.find(line=>line.includes("尚未核对的候选项"));
  assert.ok(hint?.includes('["notices/sign.txt"]'),hint);
  assert.ok(llm.calls[3]!.options.tools?.some(t=>t.name==="local_notes.patch"));
  assert.deepEqual(seen.map(c=>c.arguments.rel_path ?? c.arguments.rel_dir),
    ["notices/web.txt","notices/app.txt","unrelated/sign.txt","notices","notices/sign.txt","notices/app.txt"]);
  assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
});

test("recent changes count new entries but repeated results only focus the next step until new evidence", async () => {
  const request = "请检索近期变更并逐份对比 spring.md、autumn.md 与 board.md。";
  const {llm,seen} = await run(({call_index:i}) => {
    if (!i) return {tool_calls:bundle};
    if (i<=6) return {tool_calls:[{tool_name:"changes.recent",call_id:"recent"+i,arguments:{limit:i,workspace_id}}]};
    if (i===7) return {tool_calls:[read("extra.md")]};
    return {text:"已核对四份材料。"};
  },request,(call,reply)=>{
    if (call.tool_name==="changes.recent") {
      reply.status="success";
      reply.content={workspace_id,changes:[{rel_path:"board.md",version:Math.min(Number(call.arguments.limit),4)}]};
    }
  });
  assert.equal(llm.callCount,9);
  const has = (i:number,name:string) => llm.calls[i]!.options.tools?.some(t=>t.name===name);
  for(let i=1;i<=6;i++) assert.ok(has(i,"changes.recent"),"round "+i);
  assert.ok(!has(7,"changes.recent"));
  assert.ok(has(7,"workspace.read_file"));
  assert.equal(seen.at(-1)?.arguments.rel_path,"extra.md");
  assert.ok(has(8,"changes.recent"));
});

test("an ordered set of named files can reach a single optional review after two full, reordered repeats",async()=>{
  for (const agree of [true,false]) {
    const question="开馆日期不一致，请确认采用哪份资料？";
    const {llm,seen,result}=await run(({call_index:i})=>{
      if (i<3) return {tool_calls:i===1 ? bundle.toReversed() : bundle};
      return agree ? {tool_calls:[patch()]} : {text:question};
    },message,(call,reply)=>{
      if (!agree && call.arguments.rel_path==="autumn.md") reply.content.content="周六";
    });
    assert.equal(llm.callCount,4);
    for (const step of llm.calls.slice(0,3)) assert.ok(step.options.tools?.some(t=>t.name==="workspace.read_file"));
    const next=llm.calls[3]!;
    assert.deepEqual(next.options.tools?.map(t=>t.name),["local_notes.patch"]);
    assert.notEqual(next.options.tool_choice,"required");
    const prompt=next.envelope.dynamic_suffix.join("\n");
    for (const [path,body] of files) assert.ok(prompt.includes(JSON.stringify([workspace_id,path,
      !agree && path==="autumn.md" ? "周六" : body])));
    assert.deepEqual(seen,agree ? [...bundle,patch()] : bundle);
    if (agree) assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
    else assert.equal(result.text,question);
  }
});

test("a focused edit never reinterprets a read, a malformed anchor or an unrelated batch as a proposal",async()=>{
  for (const batch of [[read("extra.md")],[patch({rel_path:"spring.md"})],[patch({target_text:"周二"})],
    [patch({target_text:"unknown"})],[patch({replacement_text:"开馆日期：周二"})],[patch(),read("extra.md")],
    [patch(),patch()],[{...patch(),arguments_parse_error:"incomplete"}],[patch({workspace_id:"ws_other"})]]) {
    const {llm,seen}=await run(({call_index:i})=>i<3 ? {tool_calls:bundle} : i===3 ? {tool_calls:batch} :
      i===4 ? {tool_calls:[read("extra.md")]} : {text:"还需核对日期。"});
    assert.equal(llm.calls[3]!.options.tools?.length,1);
    assert.ok(llm.calls[4]!.options.tools?.some(t=>t.name==="workspace.read_file"));
    assert.deepEqual(seen,[...bundle,read("extra.md")]);
  }
});

test("real traversal and additional work can still discover new files after reordered repeats",async()=>{
  for (const tail of ["沿着引用逐级核实其他说明。","跟随引用，读完所有资料。","沿链接核实剩余资料。",
    "依次核对每份记录的下一步指针。","另创建一份摘录 summary.md。","请运行测试。"]) {
    const {llm,seen}=await run(({call_index:i})=>i<3 ? {tool_calls:i===1 ? bundle.toReversed() : bundle} :
      i===3 ? {tool_calls:[read("extra.md")]} : {text:"还需核对日期。"},message+tail);
    assert.ok(llm.calls[3]!.options.tools?.some(t=>t.name==="workspace.read_file"),tail);
    assert.deepEqual(seen,[...bundle,read("extra.md")],tail);
  }
});

test("a changed version, inconsistent set, foreign scope or partial page keeps inspection open",async()=>{
  for (const kind of ["page","version","subset","extra","foreign","mixed"]) {
    const {llm,seen}=await run(({call_index:i})=>{
      if (i===0) return {tool_calls:bundle};
      if (i===1 && kind==="version") return {tool_calls:[read("autumn.md",{start_line:1})]};
      if (i===1 && kind==="extra") return {tool_calls:[read("other.md")]};
      if (i===1 && kind==="mixed") return {tool_calls:bundle.slice(0,1)};
      if (i<=3) return {tool_calls:kind==="subset" ? bundle.slice(0,2) : bundle};
      return {text:"还需核对日期。"};
    },message,(call,reply)=>{
      if (call.arguments.rel_path!=="autumn.md") return;
      if (kind==="page") reply.next_cursor="line:2";
      if (kind==="version" && call.arguments.start_line) reply.content.content_version="b";
      if (kind==="foreign") reply.content.workspace_id="ws_other";
    });
    assert.ok(llm.calls[3]!.options.tools?.some(t=>t.name==="workspace.read_file"),kind);
    if (kind!=="mixed") assert.ok(llm.calls[4]!.options.tools?.some(t=>t.name==="workspace.read_file"),kind);
    assert.equal(seen.some(call=>call.tool_name==="local_notes.patch"),false);
  }
});
