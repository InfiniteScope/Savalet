import assert from "node:assert/strict";
import test from "node:test";
import { createMockSavaletdClient, type RequestContext, type ToolCall, type ToolResult } from "@savalet/contracts";
import { MockLlmGateway, type MockGatewayHandler } from "@savalet/llm-gateway";
import { ToolRuntime } from "@savalet/tool-runtime";
import { handleRequest, type OrchestratorDeps } from "./index.ts";

const workspace_id = "ws_garden";
const read = (rel_path:string, options = {}):ToolCall => ({
  call_id:"read-" + rel_path, tool_name:"workspace.read_file", arguments:{workspace_id,rel_path,...options},
});
const list:ToolCall = {call_id:"list",tool_name:"workspace.list_files",arguments:{workspace_id}};
const patch = (rel_path:string, target_text = "red", replacement_text = "green"):ToolCall => ({
  call_id:"patch-" + rel_path, tool_name:"local_notes.patch", arguments:{workspace_id,rel_path,target_text,replacement_text},
});
const create = (rel_path:string):ToolCall => ({
  call_id:"create-" + rel_path, tool_name:"local_notes.write", arguments:{workspace_id,rel_path,mode:"create",content:"notes"},
});

async function run(message:string, sources:Record<string,string>, handler:MockGatewayHandler,
    override?:(call:ToolCall)=>Partial<ToolResult>|undefined, deps:Partial<OrchestratorDeps> = {}) {
  const seen:ToolCall[] = [];
  const files = new Map(Object.entries(sources));
  const llm = new MockLlmGateway({ handler });
  class InMemory extends ToolRuntime {
    override async invoke(_ctx:RequestContext, call:ToolCall):Promise<ToolResult> {
      seen.push(call);
      const custom = override?.(call);
      const {tool_name, arguments:args} = call;
      const path = String(args.rel_path);
      const file = {workspace_id,rel_path:path};
      let content:ToolResult["content"] = {};
      if (tool_name === "workspace.read_file") {
        const body = files.get(path) ?? "unrelated";
        const lines = body.split("\n").length;
        content = {...file,content:body,start_line:1,end_line:lines,total_lines:lines};
      } else if (tool_name === "workspace.list_files") {
        content = {workspace_id,rel_dir:"",entries:[...files.keys()].map(rel_path => ({kind:"file",rel_path,name:rel_path}))};
      } else if (!custom?.status || custom.status === "success") {
        const body = tool_name === "local_notes.patch"
          ? files.get(path)!.replace(String(args.target_text), String(args.replacement_text)) : String(args.content);
        files.set(path,body);
        content = {...file,auto_approved:true,bytes_written:Buffer.byteLength(body)};
      }
      return {call_id:call.call_id,status:"success",evidence_ids:[],truncated:false,content,...custom};
    }
  }
  const tools = new InMemory();
  for (const name of ["workspace.read_file","workspace.list_files","local_notes.write","local_notes.patch","verifier.run_script"]) {
    tools.register({name,action:"note.write",description:name,resolveTarget:()=>({scope:"ws:garden"}),
      execute:async()=>{throw new Error("unexpected");}});
  }
  const result = await handleRequest({
    request_id:"work",session_id:"mock",received_at:"2026-12-01T12:00:00Z",message,
    viewer:{role:"owner",user_id:"owner",visible_scopes:["ws:garden"]},
    interaction_mode:"work",location:{kind:"local",workspace_id},
  },{
    llm,tools,ipc:createMockSavaletdClient(),controlledFileReview:true,
    workCheckpoint:{done:[],seen:[],verified:()=>false,onRead(){}},...deps,
  });
  return {llm,seen,result,files};
}

const chain = "从 guide/start.md 开始沿着引用逐一读取，最后生成 output.md。";
const guide = {
  "guide/start.md":"种植\n下一份：guide/soil.md",
  "guide/soil.md":"沙土\nnext: guide/herbs.md",
  "guide/herbs.md":"罗勒",
  "guide/aside.md":"next: guide/unused.md",
};

test("a repeated entry points to one unvisited prose reference without automatically reading it",async()=>{
  const entry=read("guide/start.md");
  const second="guide/notes/soil.md", third="guide/notes/养护.txt";
  for (const body of ["土壤资料可参考"+second+"，详述酸碱度。","详见《"+second+"》。",
    "See "+second+".","参阅 "+second+"；另见 "+second+"。","[土壤]("+second+")。"]) {
    const sources={"guide/start.md":body,[second]:"地温参见："+third+"。",[third]:"保温要点",
      "guide/more.md":"参见 guide/not-linked.md。"};
    const {llm,seen,result}=await run(chain,sources,({call_index:i,envelope,options})=>{
      if (i===0) return {tool_calls:[entry]};
      if (i===1) return {tool_calls:[entry,list]};
      if (i===3) return {tool_calls:[entry]};
      if (i===2 || i===4) {
        const hint=envelope.dynamic_suffix.find(line=>line.includes("未读引用"));
        const path=i===2?second:third;
        return hint?.includes(path) && options.tools?.some(t=>t.name==="workspace.read_file")
          ? {tool_calls:[read(path)]} : {text:"未核实链接。"};
      }
      return i===5 ? {tool_calls:[create("output.md")]} : {text:"已生成 output.md。"};
    });
    assert.deepEqual(seen.slice(0,4),[entry,list,read(second),read(third)],body);
    assert.equal(llm.callCount,7);
    for (const i of [2,4]) {
      const prompt=llm.calls[i]!.envelope.dynamic_suffix.join("");
      assert.doesNotMatch(prompt,/未收到写入回执的路径/);
      assert.match(prompt,/仅作线索/);
    }
    assert.match(llm.calls[5]!.envelope.dynamic_suffix.join(""),/保温要点/);
    assert.deepEqual(result.warnings,[]);
  }
});

test("repeating ambiguous or invalid sources cannot promote a directory entry or side document",async()=>{
  const entry=read("guide/start.md");
  const path="guide/notes/soil.md";
  for (const body of ["没有外部资料。","记录中的文件名 "+path+"。","参见 guide/start.md。",
    "参见 "+path+"，另见 guide/notes/seeds.md。","详见 "+path+"，附表 data.csv。",
    "参见 ../"+path+"。","参见 /"+path+"。","参见 guide2/notes/soil.md。","参见 guide/private/key.md。",
    "参见 https://example.org/"+path+"。","如果批准，参见 "+path+"。","参见 "+path+"?x=1。"]) {
    const {llm,seen}=await run(chain,{"guide/start.md":body,[path]:"资料","guide/side.md":"参见 "+path+"。"},
      ({call_index:i})=>!i ? {tool_calls:[list,entry,read("guide/side.md")]} :
        i===1 ? {tool_calls:[entry]} : {text:"请确认阅读范围。"});
    assert.ok(llm.calls.slice(2).every(c=>!c.envelope.dynamic_suffix.join("").includes("未读引用")),body);
    assert.ok(!seen.some(c=>c.arguments.rel_path===path),body);
  }
});

test("a complete local batch follows only the requested trail, even when earlier links arrived out of order",async()=>{
  const entry = read("guide/start.md");
  const side = read("guide/aside.md");
  const second = read("guide/soil.md");
  for (const batches of [[[entry,list]],[[list,entry]],[[second,side,list,entry]],[[side,second,list],[entry,list]]]) {
    const {llm,seen,result} = await run(chain,guide,({call_index:i,envelope})=>{
      if (batches[i]) return {tool_calls:batches[i]};
      if (!envelope.dynamic_suffix.join("").includes("罗勒")) return {text:"未能核实末项。"};
      return i === batches.length ? {tool_calls:[create("output.md")]} : {text:"已生成 output.md。"};
    });
    assert.equal(llm.callCount,batches.length + 2);
    assert.deepEqual(seen.filter(c=>c.tool_name==="workspace.read_file").map(c=>c.arguments.rel_path).sort(),
      [...(batches.flat().includes(side) ? ["guide/aside.md"] : []),"guide/herbs.md","guide/soil.md","guide/start.md","output.md"]);
    const prompt = llm.calls[batches.length]!.envelope.dynamic_suffix.join("");
    for (const word of ["种植","沙土","罗勒"]) assert.ok(prompt.includes(word));
    assert.deepEqual(result.warnings,[]);
  }
});

test("a long chain can start with a truncated listing, without treating directory entries as links",async()=>{
  const paths = Array.from({length:29},(_,i)=>i ? "guide/season-"+i+".md" : "guide/start.md");
  const sources = Object.fromEntries(paths.map((path,i)=>[path,"crop-"+i+(paths[i+1] ? "\nnext: "+paths[i+1] : "")]));
  const {llm,seen,result} = await run(chain,sources,({call_index:i})=>[
    {tool_calls:[read(paths[0]!),list]},
    {tool_calls:[create("output.md")]},
    {text:"已生成 output.md。"},
  ][i]!,call=>call.tool_name==="workspace.list_files" ? {truncated:true,
    content:{workspace_id,entries:[{name:"unlinked.md",rel_path:"guide/unlinked.md",kind:"file"}],truncated:true}} : undefined);
  assert.deepEqual(seen.filter(call=>call.tool_name==="workspace.read_file").map(call=>call.arguments.rel_path),[...paths,"output.md"]);
  assert.equal(llm.callCount,3);
  assert.deepEqual(result.warnings,[]);
});

test("partial, ambiguous, failed and mixed batches never schedule a speculative read",async()=>{
  const entry = read("guide/start.md");
  const other = read("guide/soil.md");
  for (const mode of ["denied","cancelled","mixed","malformed","changed","foreign","partial","prior",
    "conditional","duplicate","guard","cursor","oversize","cycle"]) {
    const files = {...guide};
    if (mode==="conditional") files["guide/start.md"] += "\n如果土壤合适";
    if (mode==="guard") files["guide/start.md"] = '{"condition":"permitted","next":"guide/soil.md"}';
    if (mode==="duplicate") files["guide/start.md"] = '{"next":null,"next":"guide/soil.md"}';
    if (mode==="oversize") files["guide/start.md"] += "\n"+"x".repeat(9000);
    if (mode==="cycle") files["guide/soil.md"] = "next: guide/start.md";
    const batch = mode==="mixed" ? [entry,create("output.md")] :
      mode==="malformed" ? [entry,{...list,arguments_parse_error:"invalid"}] :
      mode==="changed" ? [entry,read("guide/start.md",{start_line:1})] :
      mode==="cycle" ? [other,entry,list] : [entry,list];
    const {seen} = await run(chain,files,({call_index:i})=>{
      if (mode==="prior" && i===0) return {tool_calls:[read("guide/soil.md",{start_line:1})]};
      return i===(mode==="prior"?1:0) ? {tool_calls:batch} : {text:"请核对路径。"};
    },call=>{
      if (call.tool_name==="workspace.list_files") {
        if (mode==="denied" || mode==="cancelled") return {status:mode};
        if (mode==="foreign") return {content:{workspace_id:"ws_other"}};
      }
      if (mode==="prior" && call.arguments.rel_path==="guide/soil.md" ||
          mode==="partial" && call.arguments.rel_path==="guide/start.md") return {truncated:true};
      if (mode==="cursor" && call.arguments.rel_path==="guide/start.md") return {content:{
        workspace_id,rel_path:"guide/start.md",start_line:1,end_line:1,total_lines:1,
        content:"next: guide/soil.md",next_cursor:"line:2",
      }};
    });
    assert.ok(!seen.some(call=>call.call_id.startsWith("follow_reference_")),mode);
  }
});

test("link traversal still reserves the last action and final response at an explicit ceiling",async()=>{
  const {seen,llm} = await run(chain,guide,({call_index:i})=>i===0 ? {tool_calls:[list,read("guide/start.md")]} :
    {text:"还需要核实末项。"},undefined,{harnessConfig:{max_agent_steps:4}});
  assert.deepEqual(seen.map(call=>call.arguments.rel_path),[undefined,"guide/start.md","guide/soil.md"]);
  assert.ok(llm.calls[1]!.options.tools?.some(tool=>tool.name==="local_notes.write"));
});

const edit = "根据 spring.md 和 summer.md 修改 ledger.md，保留格式及未涉及的条目。";
const records = {"spring.md":"green","summer.md":"use green","ledger.md":"red"};
const bundle = Object.keys(records).map(path=>read(path));

test("a stalled local edit with all sources and the target visible can propose one optional diff",async()=>{
  for (const variant of [false,true]) {
    const {llm,seen,result} = await run(edit,records,({call_index:i,options})=>{
      if (!i) return {tool_calls:bundle};
      if (options.tools?.length===1 && options.tools[0]!.name==="local_notes.patch") {
        return {tool_calls:[patch("ledger.md")]};
      }
      return {tool_calls:variant ? Object.keys(records).map(path=>read(path,{start_line:1})) : bundle};
    },call=>call.tool_name==="local_notes.patch" ? {status:"pending_approval"} : undefined);
    assert.equal(llm.callCount,3);
    assert.notEqual(llm.calls[2]!.options.tool_choice,"required");
    assert.deepEqual(seen.filter(c=>c.tool_name==="local_notes.patch"),[patch("ledger.md")]);
    assert.equal(seen.filter(c=>c.tool_name==="workspace.read_file").length,variant ? 6 : 3);
    assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
  }
});

test("a scoped edit still permits a question and rejects an unrelated batch during the optional diff",async()=>{
  for (const mixed of [false,true]) {
    const question="两种颜色都可用，请确认采用哪种？";
    const {result,seen,llm} = await run(edit,records,({call_index:i})=>{
      if (i<2) return {tool_calls:[list,...bundle]};
      if (mixed && i===2) return {tool_calls:[patch("ledger.md"),create("extra.md")]};
      return {text:question};
    });
    assert.deepEqual(llm.calls[2]!.options.tools?.map(tool=>tool.name),["local_notes.patch"]);
    assert.equal(result.text,question);
    assert.ok(result.warnings.includes("NO_WRITE_RECEIPT"));
    assert.ok(!seen.some(call=>call.tool_name.startsWith("local_notes.")));
  }
});

test("missing preimages or fresh candidates keep inspection open",async()=>{
  for (const mode of ["partial","missing","changed","cancelled","new","failed","long"]) {
    const files = {...records,"new.md":"additional"};
    if (mode==="long") files["summer.md"]="x".repeat(9000);
    const {llm,seen} = await run(edit,files,({call_index:i})=>{
      if (!i) return {tool_calls:mode==="missing" ? bundle.slice(0,2) : bundle};
      if (i===1) return {tool_calls:mode==="new" ? [list,...bundle] : mode==="changed" || mode==="cancelled" ?
        [read("summer.md",{start_line:1})] : [read(mode==="missing"?"spring.md":"ledger.md")]};
      return {text:"请确认修订范围。"};
    },call=>{
      if (call.arguments.rel_path!=="summer.md") return;
      if (mode==="failed") return {status:"failed",content:{reason_code:"PATH_NOT_FOUND"}};
      if (mode==="partial") return {truncated:true,next_cursor:"line:2"};
      if (mode==="cancelled" && call.arguments.start_line) return {status:"cancelled"};
      if (mode==="changed" && call.arguments.start_line) return {content:{workspace_id,rel_path:"summer.md",
        content:"use blue",start_line:1,end_line:1,total_lines:1}};
    });
    assert.ok(llm.calls[2]!.options.tools?.some(tool=>tool.name==="workspace.read_file"),mode);
    assert.ok(!seen.some(call=>call.tool_name.startsWith("local_notes.")));
  }
});

test("a repeated read after a verified delivery is not a reason to repeat the action",async()=>{
  const {llm,seen,result} = await run(chain,guide,({call_index:i,options})=>{
    if (!i) return {tool_calls:[read("guide/start.md")]};
    if (i===1) return {tool_calls:[create("output.md")]};
    if (i===2) return {tool_calls:[read("output.md")]};
    if (i===3 && options.tools) return {tool_calls:[patch("output.md","notes","extra")]};
    return {text:"已生成 output.md。"};
  });
  assert.equal(llm.calls[3]!.options.tools,undefined);
  assert.deepEqual(seen.filter(c=>c.tool_name==="local_notes.patch"),[]);
  assert.deepEqual(result.warnings,[]);
});

test("an identical read-back with new options closes only after the remaining targets are delivered",async()=>{
  const files = {"rose.ts":"red","rose.test.ts":"red","care.md":"red"};
  const message = "修改 rose.ts、rose.test.ts 和 care.md，补充测试，禁止运行。";
  const {llm,seen,result} = await run(message,files,({call_index:i})=>[
    {tool_calls:Object.keys(files).map(path=>read(path))},
    {tool_calls:[patch("rose.ts"),patch("rose.test.ts")]},
    {tool_calls:[read("rose.ts")]},
    {tool_calls:[patch("care.md")]},
    {tool_calls:[read("rose.test.ts",{start_line:1})]},
    {text:"已修改三份文件，未运行测试。"},
  ][i]!);
  assert.ok(llm.calls[3]!.options.tools?.some(tool=>tool.name==="local_notes.patch"));
  assert.equal(llm.calls[5]!.options.tools,undefined);
  assert.equal(seen.filter(call=>call.tool_name==="local_notes.patch").length,3);
  assert.deepEqual(result.warnings,[]);
});
