import assert from "node:assert/strict";
import test from "node:test";
import { createMockSavaletdClient, type RequestContext, type ToolCall, type ToolResult } from "@savalet/contracts";
import { LlmGatewayError, MockLlmGateway, type MockGatewayHandler } from "@savalet/llm-gateway";
import { ToolRuntime } from "@savalet/tool-runtime";
import { handleRequest, type OrchestratorDeps } from "./index.ts";
import { claimsDelivery, contradictedField, unstructuredCall } from "./routes/work-review.ts";
import { planWork } from "./work-plan.ts";

const workspace_id = "ws_lab";
const read = (rel_path: string, n = 0): ToolCall => ({
  call_id: "read_" + rel_path + n, tool_name: "workspace.read_file", arguments: { workspace_id, rel_path },
});
const write = (rel_path: string, mode = "create"): ToolCall => ({
  call_id: "write_" + rel_path, tool_name: "local_notes.write",
  arguments: { workspace_id, rel_path, mode, content: "saved" },
});

async function simulate(message: string, handler: MockGatewayHandler, deps: Partial<OrchestratorDeps> = {},
  override?: (call: ToolCall) => Partial<ToolResult> | undefined, verifier = false) {
  const seen: ToolCall[] = [];
  const streamed: string[] = [];
  const saved = new Set<string>();
  const llm = new MockLlmGateway({ handler });
  class Tools extends ToolRuntime {
    override async invoke(_ctx: RequestContext, call: ToolCall): Promise<ToolResult> {
      seen.push(call);
      const path = String(call.arguments.rel_path);
      const file = { rel_path: path, workspace_id };
      const isWrite = call.tool_name === "local_notes.write" || call.tool_name === "local_notes.patch";
      const custom = override?.(call);
      if (isWrite && (!custom || custom.status === "success")) saved.add(path);
      const content = isWrite ? { ...file, auto_approved: true, bytes_written: 5 } :
        call.tool_name === "workspace.read_file" ? { ...file, content: saved.has(path) ? "saved" : "content-" + path,
          start_line: 1, end_line: 1, total_lines: 1 } : { total: 0, files: [] };
      return { call_id: call.call_id, status: "success", evidence_ids: [], truncated: false, content, ...custom };
    }
  }
  const tools = new Tools();
  for (const name of ["workspace.read_file", "local_notes.write", "local_notes.patch", "catalog.query", "knowledge.slice", "knowledge.search","workspace.search_files",
    "workspace.list_files", "workspace.aggregate", ...(verifier ? ["verifier.run_script"] : [])]) {
    tools.register({ name, action: "note.write", description: name,
      resolveTarget: () => ({ scope: "ws:lab" }), execute: async () => { throw new Error("unexpected"); } });
  }
  const ctx: RequestContext = {
    request_id: "request", session_id: "session", received_at: "2026-12-22T12:00:00Z", message,
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:lab"] },
    interaction_mode: "work", location: { kind: "local", workspace_id },
  };
  const result = await handleRequest(ctx, {
    ipc: createMockSavaletdClient(), llm, tools, ...deps,
    onTrace(event) { if (event.type === "text_delta") streamed.push(event.text); },
  });
  return { result, llm, seen, streamed: streamed.join("") };
}

test("negating a completion claim cannot hide a separate delivery assertion",()=>{
  assert.equal(claimsDelivery("两份记录均在复审，并非已完成。"),false);
  assert.equal(claimsDelivery("这不代表已经保存。"),false);
  assert.equal(claimsDelivery("任务并非已完成，但已经保存文档。"),true);
  assert.equal(claimsDelivery("我已修改文件，这不代表已完成。"),true);
});

test("only a direct completion mark on a uniquely named scalar conflicts with a current field",()=>{
  const content="地点：图书馆\n时间：09:30\nGuest: Taylor\n人数: 10\n";
  assert.deepEqual(contradictedField("已完成修改。\n- 地点：图书馆 ✓\n- **时间**：10:30 ✅",content),
    {key:"时间",current:"09:30"});
  assert.deepEqual(contradictedField("Current values\nGuest: Alex ✔",content),{key:"Guest",current:"Taylor"});
  for(const text of [
    "时间：9:30 ✓","人数: 10.00 ✓","Guest: TAYLOR ✓","地点：图书馆 ✓","地址：剧场 ✓","地点：剧场",
    "计划如下\n地点：剧场 ✓","已核对来源\n地点：剧场 ✓","审批单\n地点：剧场 ✓","旧值\n地点：剧场 ✓",
    "Expected values\nGuest: Alex ✓","> 地点：剧场 ✓","地点：图书馆 → 剧场 ✓","地点：改为剧场 ✓",
    "地点：剧场 ✓\n地点：图书馆 ✓","地点：剧场 ✓（目标值）","地点：剧场？ ✓",
  ]) assert.equal(contradictedField(text,content),undefined,text);
  for(const other of [content+"地点：音乐厅",content+"  地点：音乐厅",content+"地点：",content+"<redacted-path>","地点：图书馆，旧址：剧场"]) {
    assert.equal(contradictedField("地点：剧场 ✓",other),undefined,other);
  }
});

test("a false checked field on controlled resume cannot stream, close the task, or trigger automatic repair",async()=>{
  const message="核实活动的变更和审批意见，若条件齐全，更新 event.txt，保留原格式。不需要额外文件。";
  const claim="已核对修改。\n- 地点：南厅 ✓\n- 日期：周五 ✓";
  for(const mode of ["pause","propose","unrelated","partial","foreign","not-verified","other","no-review"]) {
    const patch:ToolCall={call_id:"fix",tool_name:"local_notes.patch",
      arguments:{workspace_id,rel_path:"event.txt",target_text:"日期：周二",replacement_text:"日期：周五"}};
    const {result,llm,streamed,seen}=await simulate(mode==="no-review" ? "修改 event.txt 的标题，保留格式。" : message,({call_index:i})=>{
      if (!i) return {tool_calls:[read("event.txt")]};
      if (i===2 && mode==="propose") return {tool_calls:[patch]};
      if (i===2 && mode==="unrelated") return {tool_calls:[{...patch,arguments:{...patch.arguments,target_text:"南厅",replacement_text:"西厅"}}]};
      return {text:claim};
    },{controlledFileReview:true,workCheckpoint:{done:[mode==="other" ? "else.txt" : "event.txt"],
      seen:["event.txt"],verified:()=>mode!=="not-verified",onRead(){}}},
    call=>call.tool_name==="workspace.read_file" ? {
      truncated:mode==="partial",content:{rel_path:"event.txt",workspace_id:mode==="foreign"?"other":workspace_id,
      start_line:1,end_line:2,total_lines:2,content:"地点：南厅\n日期：周二"},
    } : {status:"pending_approval"});
    if (mode==="pause" || mode==="propose" || mode==="unrelated") {
      assert.equal(llm.callCount,3,result.text);
      assert.ok(llm.calls[2]!.envelope.dynamic_suffix.join("\n").includes('"key":"日期","current":"周二"'));
      assert.doesNotMatch(streamed,/周五/);
      assert.doesNotMatch(result.text,/周五/);
      assert.equal(result.warnings.includes("WORK_INCOMPLETE"),mode!=="propose");
      assert.equal(result.warnings.includes("APPROVAL_REQUIRED"),mode==="propose");
      assert.equal(seen.some(c=>c.call_id==="fix"),mode==="propose");
    } else {
      assert.ok(llm.calls.every(c=>!c.envelope.dynamic_suffix.join("\n").includes("目标文件本轮回读不符")),mode);
      if (mode!=="other") assert.equal(llm.callCount,2,mode);
    }
  }
});

test("mixed source constraints cannot authorize unscoped, conditional or forbidden edits",()=>{
  const base="Fix this repository using the rules in src/spec.md. Edit the existing Rust files in place. Keep the current API unchanged. Do not edit documentation.";
  assert.equal(planWork(base).limits?.manual,true);
  for (const msg of [base+" Do not edit any files.",base+" Do not edit tests.",base+" Only read the repository, no edits.",
    base+" Preserve source code.",base+" Keep every file unchanged.",base+" Leave all source files as is.",
    base+" Keep the existing Rust files unchanged.",base+" Exclude test modules.",base+" No source changes.",
    base.replace("Edit the existing Rust files","Edit the existing files"),base.replace("using the rules in src/spec.md",""),
    base.replace("Edit","If appropriate, edit"),base.replace("Edit","For example, edit")]) {
    assert.equal(planWork(msg).change,false,msg);
  }
});

test("productive work can continue beyond thirty-two steps but honors explicit ceilings and leaves a final answer", async () => {
  for (const [max, count, expectedCalls] of [[0,25,26],[0,40,41],[0,90,80],[32,45,32],[5,12,5]] as const) {
    const { result, llm, seen } = await simulate("综合对比多份材料中的版本变化。",
      ({ call_index, options }) => options.tools && call_index < count
        ? { tool_calls: [read("source-" + call_index + ".md")] } : { text: "保留第 1 版与末版的差异。" },
      { harnessConfig: { max_agent_steps: max } });
    assert.equal(result.route,"AGENT_LOOP");
    assert.equal(llm.callCount, expectedCalls);
    assert.equal(seen.length, expectedCalls - 1);
    assert.equal(result.usage.model_calls, expectedCalls);
    assert.ok(!result.warnings.includes("BUDGET_EXHAUSTED"));
    if (max || count >= 80) assert.equal(llm.calls.at(-1)?.options.tools, undefined);
    if (expectedCalls > 20) {
      const lastPrompt = llm.calls.at(-1)!.envelope.dynamic_suffix.join("\n");
      assert.match(lastPrompt, /本轮确已取得正文/);
      assert.match(lastPrompt, /content-source-0\.md/);
      assert.match(lastPrompt, /content-source-20\.md/);
    }
  }
});

test("directory churn alone cannot extend an automatic plan", async () => {
  const { llm } = await simulate("综合对比多份材料中的版本变化。", ({ call_index, options }) => options.tools
    ? { tool_calls: [{ call_id: "list"+call_index, tool_name: "catalog.query", arguments: { offset: call_index * 10 } }] }
    : { text: "没有找到相关资料。" });
  assert.equal(llm.callCount,10);
  assert.ok(llm.calls.some(call => call.envelope.dynamic_suffix.join("").includes("刚才未取得新正文")));
});

const search = (i:number): ToolCall => ({call_id:"query_"+i,tool_name:"knowledge.search",
  arguments:{workspace_id,query:"query "+i}});
const passage = (id:string,text:string,line:number,score=1) => ({
  evidence_id:id,doc_id:"report",source_type:"note",source_id:"report",visibility:"ws:lab",
  content_version:"v1",title:"Evidence",text,score,locator:{workspace_id,path:"report.md",start_line:line,end_line:line},
});

test("local claim review repairs a contradicted citation or a dropped requested subject without new tools",async()=>{
  const hits = [passage("ev_x","温室编号 GH-32。水箱容量为 45 升。",1),passage("ev_y","温室编号 GH-18。水箱容量为 38 升。",2)];
  const full = "GH-32。水箱容量为 45 升 [ev_x]。GH-18。水箱容量为 38 升 [ev_y]。";
  for (const draft of ["GH-32。水箱容量为 45 升 [ev_x]。",full.replace("45 升","48 升")]) {
    const {llm,seen,result,streamed}=await simulate("在知识库中分别查一下 GH-32 和 GH-18 的水箱容量。",({call_index})=>
      call_index === 0 ? {tool_calls:[search(0)]} : {text:call_index === 1 ? draft : full}, {},
      ()=>({content:{hits}, evidence_ids:hits.map(hit=>hit.evidence_id)}));
    assert.equal(llm.callCount,3);
    assert.equal(llm.calls[2]!.options.tools,undefined);
    assert.deepEqual(seen,[search(0)]);
    assert.equal(result.text,full);
    assert.doesNotMatch(streamed,/48 升/);
    assert.deepEqual(result.evidence_ids,["ev_x","ev_y"]);
    assert.ok(!result.warnings.includes("WORK_INCOMPLETE"));
  }
});

test("local review skips questions, conditional instructions, unavailable labels and case differences",async()=>{
  const hits = [passage("ev_f","Oak-27 is waterproof.",1),passage("ev_g","Fir-11 is water resistant.",2)];
  const query = "Check both Oak-27 and Fir-11 in the library.";
  for (const [question,reply] of [
    [query,"Oak-27 or Fir-11, which do you want?"],
    [query,"Oak-27 is waterproof and fir-11 is resistant."],
    ["Check both Oak-27 and Spruce-14 in the library.","Oak-27 is waterproof."],
    ["Check both Oak-27 and Fir-11 in the library if the first entry is missing.","Oak-27 is waterproof."],
    [query,"The former is waterproof. The latter is water resistant."],
  ] as const) {
    const {llm,result}=await simulate(question,({call_index})=>call_index === 0
      ? {tool_calls:[search(0)]} : {text:reply}, {},
      ()=>({content:{hits}, evidence_ids:hits.map(hit=>hit.evidence_id)}));
    assert.equal(llm.callCount,2,question);
    assert.equal(result.text,reply);
  }
});

test("the attribution check cannot exceed an explicit step limit or silently certify missing items",async()=>{
  const hits = [passage("ev_m","螺旋桨型号“晨光”重 14 克。",1),passage("ev_n","螺旋桨型号“夜雨”重 22 克。",2)];
  const {llm,seen,result}=await simulate("请分别查询“晨光”和“夜雨”两种螺旋桨的重量。",({call_index})=>
    call_index === 0 ? {tool_calls:[search(0)]} : {text:"晨光重 14 克 [ev_m]。"},
    {harnessConfig:{max_agent_steps:2}},()=>({content:{hits}, evidence_ids:["ev_m","ev_n"]}));
  assert.equal(llm.callCount,2);
  assert.deepEqual(seen,[search(0)]);
  assert.ok(result.warnings.includes("WORK_INCOMPLETE"));
  assert.match(result.text,/第 2 项/);
  assert.deepEqual(result.evidence_ids,["ev_m"]);
});

test("clear swaps are repaired before display without an extra model request",async()=>{
  const hits = [passage("ev_m","山脚营地八点开放。",1),passage("ev_n","山顶营地九点开放。",2)];
  const draft = "山脚营地八点开放 [ev_n]。山顶营地九点开放 [ev_m]。";
  const {llm,streamed,result}=await simulate("请查一下知识库的营地开放时间。",({call_index})=>
    call_index === 0 ? {tool_calls:[search(0)]} : {text:draft},
    {},()=>({content:{hits}, evidence_ids:["ev_m","ev_n"]}));
  assert.equal(llm.callCount,2);
  assert.equal(result.text,"山脚营地八点开放 [ev_m]。山顶营地九点开放 [ev_n]。");
  assert.ok(!streamed.includes(draft));
});

test("a failed attribution retry cannot start a new operation or certify a disputed citation",async()=>{
  for (const repeat of [true,false]) {
    const draft = "最大功率为 17 W [ev_power]。";
    const {seen,result,streamed}=await simulate("查询知识库中标注的最大功率。",({call_index})=>
      call_index === 0 ? {tool_calls:[search(0)]} : call_index === 1 || repeat ? {text:draft} : {tool_calls:[write("wrong.md")]}, {},
      ()=>({content:{hits:[passage("ev_power","最大功率为 12 W。",1)]}, evidence_ids:["ev_power"]}));
    assert.deepEqual(seen,[search(0)]);
    assert.deepEqual(result.evidence_ids,[]);
    assert.ok(result.warnings.includes("WORK_INCOMPLETE"));
    assert.doesNotMatch(streamed,/17 W/);
    if (repeat) assert.ok(result.warnings.includes("CITATION_REVIEW_PENDING"));
  }
});

test("reporting a different file at the same count retries only the summary and trusts actual receipts",async()=>{
  for (const repair of [true,false]) {
    const {seen,result,llm,streamed}=await simulate("请创建 report.md 文件。",({call_index})=>call_index === 0
      ? {tool_calls:[write("report.md")]} : {text:repair && call_index === 2 ? "已保存 report.md。" : "已保存 ghost.md。"});
    assert.equal(llm.callCount,3);
    assert.equal(llm.calls[2]!.options.tools,undefined);
    assert.ok(result.warnings.includes("WORK_SUMMARY_RETRY"));
    assert.equal(result.warnings.includes("UNSUPPORTED_COMPLETION"),!repair);
    assert.deepEqual(seen.map(call=>call.tool_name),["local_notes.write","workspace.read_file"]);
    assert.match(result.text,/report\.md/);
    assert.doesNotMatch(streamed+result.text,/ghost\.md/);
  }
});

test("an ignored answer-only turn after duplicate reads is interrupted even without a write receipt",async()=>{
  for (const evidence of [false,true]) for (const answers of [false,true]) {
    const first=evidence ? search(0) : read("hours.md");
    const {llm,seen,result}=await simulate("查一下工作区中的开放时间。",({options})=>options.tools
      ? {tool_calls:[first]} : answers ? {text:"周五开放。"} : {tool_calls:[write("ignored.md")]},
      {},call=>call.tool_name==="knowledge.search" ? {content:{hits:[passage("ev_hours","周五开放",1)]},evidence_ids:["ev_hours"]} : undefined);
    assert.equal(llm.callCount,3);
    assert.equal(llm.calls[2]!.options.tools,undefined);
    assert.deepEqual(seen,[first]);
    assert.equal(result.warnings.includes("WORK_INTERRUPTED"),!answers);
    assert.ok(!result.warnings.includes("BUDGET_EXHAUSTED"));
    if (answers) assert.equal(result.text,"周五开放。");
    else {
      assert.match(result.text,/已停止重复读取/);
      assert.deepEqual(result.evidence_ids,evidence ? ["ev_hours"] : []);
    }
  }
});

test("variant searches converge on the actual passages, then a fresh source reopens discovery",async()=>{
  const {result,llm,seen}=await simulate("综合对比多份资料，核实差异。",({call_index:i,options})=>{
    if (i===3 && options.tools?.some(t=>t.name==="knowledge.slice")) return {tool_calls:[read("extra.md")]};
    if (i<5 && options.tools?.some(t=>t.name==="knowledge.search")) return {tool_calls:[search(i)]};
    return {text:"两份记录有分歧，详见原文。"};
  },{},call=>{
    if (call.tool_name!=="knowledge.search") return;
    const hits = [passage("e1","实际内容甲",1),passage(call.call_id==="query_2"?"alias":"e2","实际内容乙",2,0.1)];
    if (call.call_id==="query_1") {hits[0]!.score=0.9; hits.reverse();}
    return {content:{hits},evidence_ids:hits.map(hit=>hit.evidence_id)};
  });
  assert.equal(llm.callCount,6);
  const suffix=llm.calls[2]!.envelope.dynamic_suffix.join("");
  assert.match(suffix,/没有发现新内容/);
  assert.equal(suffix.split("实际内容甲").length,2);
  assert.ok(!llm.calls[3]!.options.tools?.some(t=>t.name==="knowledge.search"));
  assert.ok(llm.calls[4]!.options.tools?.some(t=>t.name==="knowledge.search"));
  assert.equal(seen.length,5);
  assert.equal(result.text,"两份记录有分歧，详见原文。");
});

test("a retired read wire gets one bounded correction without replay, permission claims or a wider menu",async()=>{
  const stale = [0,1,2].map(i => ({...search(i),tool_name:"knowledge__search",
    arguments:{query:"discard-this-argument-"+i}}));
  for (const mode of ["correct","repeat","ceiling","mixed","denied","unknown"]) {
    const {llm,seen,result}=await simulate("综合对比多份资料，核实差异。",({call_index:i})=>{
      if (i<3) return {tool_calls:[search(i)]};
      if (i===3) {
        if (mode==="mixed") return {tool_calls:[stale[0]!,read("extra.md")]};
        if (mode==="denied") return {tool_calls:[stale[0]!,read("one.md"),read("two.md")]};
        if (mode==="unknown") return {tool_calls:stale.slice(0,2).map(c=>({...c,tool_name:"other__read"}))};
        return {tool_calls:stale};
      }
      if (i===4 && mode==="repeat") return {tool_calls:stale};
      if (i===4 && mode==="correct") return {tool_calls:[read("extra.md")]};
      return {text:"两份记录有分歧。"};
    },mode==="ceiling" ? {harnessConfig:{max_agent_steps:5}} : {},call=>{
      if (call.tool_name==="knowledge.search") return {content:{hits:[passage("e1","实际内容",1)]},evidence_ids:["e1"]};
      if (mode==="denied" || mode==="unknown") return {status:"denied",content:{reason_code:"ACTION_FORBIDDEN"}};
    });
    const menu=(i:number)=>llm.calls[i]!.options.tools?.map(t=>t.name);
    assert.ok(menu(2)?.includes("knowledge.search"));
    assert.ok(!menu(3)?.includes("knowledge.search"));
    assert.equal(seen.filter(c=>c.tool_name==="knowledge.search").length,3);
    assert.ok(!seen.some(c=>c.tool_name==="knowledge__search"));
    const denied=mode==="denied" || mode==="unknown";
    assert.equal(result.warnings.includes("TOOL_DENIED_REPEATED"),denied,mode);
    const retried=mode==="correct" || mode==="repeat";
    assert.equal(result.warnings.includes("WORK_CALL_FORMAT_RETRY"),retried,mode);
    if (retried) {
      assert.deepEqual(menu(4),menu(3));
      const prompt=llm.calls[4]!.envelope.dynamic_suffix.join("");
      assert.match(prompt,/当前选项.*workspace__read_file/);
      assert.doesNotMatch(prompt,/discard-this-argument|knowledge__search/);
    }
    if (mode==="correct" || mode==="mixed") {
      assert.equal(result.text,"两份记录有分歧。");
      assert.deepEqual(seen.slice(3),[read("extra.md")]);
    } else if (!denied) {
      assert.equal(llm.callCount,mode==="ceiling" ? 4 : 5);
      assert.ok(result.warnings.includes("WORK_INTERRUPTED"));
      assert.doesNotMatch(result.text,/安全策略拒绝|无权限/);
    }
  }
});

test("new windows earn progress even when their evidence id is stable",async()=>{
  const {llm}=await simulate("请综合对比文档中的细节。",({call_index,options})=>
    call_index<38 && options.tools?.some(t=>t.name==="knowledge.search")
      ? {tool_calls:[search(call_index)]}:{text:"已核对。"}, {}, call=>{
    const n=Number(call.call_id.split("_")[1]);
    return {content:{hits:[passage("same","段落"+n,n+1)]},evidence_ids:["same"]};
  });
  assert.equal(llm.callCount,39);
  assert.match(llm.calls[38]!.envelope.dynamic_suffix.join(""),/段落37/);
});

test("source review reaches a question after redundant discovery, but continues on genuine new candidates or calculations",async()=>{
  const list = (i:number) => ({tool_name:"workspace.list_files",call_id:"list"+i,arguments:{workspace_id,max_entries:10+i}});
  const inputs = ["report.md","data.csv"];
  const question = "资料中出现两个不同的生效值，请确认采用哪条记录？";
  for (const next of ["same","new file","new calculation","partial"]) {
    const {llm,seen,result}=await simulate("根据 report.md 和 data.csv 对比统计，若生效依据冲突先询问，否则创建 final.md。",
      ({call_index:i})=>{
        if (!i) return {tool_calls:[list(0),...inputs.map(path=>read(path))]};
        if (i===1) return {tool_calls:[search(i),list(1)]};
        if (i===2) return {tool_calls:[next==="new calculation" ?
          {call_id:"sum",tool_name:"workspace.aggregate",arguments:{workspace_id,rel_path:"data.csv",sum:"value"}} :
          {call_id:"catalog",tool_name:"catalog.query",arguments:{workspace_id}}]};
        if (i===3 && (next==="new file" || next==="new calculation")) return {tool_calls:[read("addendum.md")]};
        return {text:question};
      },{},call=>{
        const entries = inputs.map(rel_path=>({rel_path,name:rel_path,kind:"file"}));
        if (call.tool_name==="workspace.list_files") return {content:{workspace_id,rel_dir:"",entries},truncated:next==="partial"};
        if (call.tool_name==="catalog.query") return {content:{workspace_id,files:next==="new file" ?
          [...entries,{rel_path:"addendum.md"}] : entries}};
        if (call.tool_name==="workspace.aggregate") return {content:{complete:true,groups:[{sum:24}]}};
        if (call.tool_name==="knowledge.search") return {content:{hits:[passage("new-id","content-report.md",1)]},evidence_ids:["new-id"]};
      });
    const focused = llm.calls[2]!;
    assert.equal(focused.envelope.dynamic_suffix.join("").includes("都已取得全文"),next!=="partial");
    assert.equal(focused.options.tools?.some(tool=>tool.name==="knowledge.search"),next==="partial");
    if (next==="same") {
      assert.equal(llm.callCount,4);
      assert.ok(llm.calls[3]!.options.tools?.some(tool=>tool.name==="workspace.read_file"));
      assert.ok(!llm.calls[3]!.options.tools?.some(tool=>tool.name==="knowledge.search"));
    } else if (next!=="partial") {
      assert.ok(llm.calls[3]!.options.tools?.some(tool=>tool.name==="knowledge.search"));
      assert.ok(llm.calls[4]!.envelope.dynamic_suffix.join("").includes("content-addendum.md"));
    }
    assert.ok(!seen.some(call=>call.tool_name==="local_notes.write"));
    assert.equal(result.text,question);
    assert.ok(result.warnings.includes("NO_WRITE_RECEIPT"));
  }
});

const reviewRequest="对照 archive.md 和 notice.md，以 notice.md 的生效记录为准，原地修改 routes.json 和 map.md，保留其余字段和段落。";
const reviewContext=():Partial<OrchestratorDeps>=>({
  controlledFileReview:true,workCheckpoint:{done:[],seen:[],verified:()=>false,onRead(){}},
});
const destinations=["routes.json","map.md"];
const reviewPatch=(rel_path:string)=>({call_id:"change-"+rel_path,tool_name:"local_notes.patch",
  arguments:{workspace_id,rel_path,target_text:"content-"+rel_path,replacement_text:"revised"}});

test("rule-based edits check the source and stop at the first human decision",async()=>{
  const instruction="Apply the rules in spec.md to a.txt and b.txt. Do not alter the heading.";
  for (const mode of ["ready","missing","source"]){
    const {seen,result}=await simulate(instruction,({call_index})=>call_index ?
      {text:"Please check the source."} : {tool_calls:mode==="source"?[reviewPatch("spec.md")]:[reviewPatch("a.txt"),reviewPatch("b.txt")]},
    reviewContext(),call=>call.tool_name==="local_notes.patch" ?
      {status:"pending_approval",content:{approval_prompt:"Confirm diff."}} :
      call.arguments.rel_path==="spec.md" && mode==="missing" ? {status:"failed",content:{}} : undefined);
    assert.deepEqual(seen.filter(c=>c.tool_name==="workspace.read_file").slice(0,3).map(c=>c.arguments.rel_path),
      ["spec.md","a.txt","b.txt"],mode);
    assert.deepEqual(seen.filter(c=>c.tool_name==="local_notes.patch").map(c=>c.arguments.rel_path),
      mode==="ready"?["a.txt"]:[],mode);
    if (mode==="ready") assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
  }
});

test("protected groups and trailing review instructions still reach only a targeted proposal",async()=>{
  for(const instruction of [
    "Read a.txt and b.txt. In both files, replace OLD with NEW. Do not change the second line.",
    "Read a.txt and b.txt. In each file replace OLD with NEW. Do not change the title line in b.txt.",
    "Apply the rules from rules.md to both a.txt and b.txt. Then perform a static review of the patch.",
    "Read rules.md. Apply it to the two files a.txt and b.txt. Review the resulting changes.",
    "Read rules.md. In a.txt and b.txt replace OLD with NEW. Do not change any other lines or files.",
    "Apply rules.md to the first line in a.txt and to the footer in b.txt. Keep everything in rules.md intact. Static review only.",
  ]){
    const {seen,result,llm}=await simulate(instruction,({call_index})=>call_index ?
      {text:"Awaiting review."}:{tool_calls:[reviewPatch("a.txt"),reviewPatch("b.txt")]},reviewContext(),
      call=>call.tool_name==="local_notes.patch"?{status:"pending_approval",content:{approval_prompt:"Confirm diff."}}:undefined);
    assert.ok(llm.calls[0]!.options.tools?.some(t=>t.name==="local_notes.patch"),instruction);
    assert.ok(!llm.calls[0]!.options.tools?.some(t=>t.name==="local_notes.write"),instruction);
    assert.deepEqual(seen.filter(c=>c.tool_name==="local_notes.patch").map(c=>c.arguments.rel_path),["a.txt"],instruction);
    assert.ok(result.warnings.includes("APPROVAL_REQUIRED"),instruction);
  }
});

test("closed creation lists need the named source and reject model-selected extra destinations",async()=>{
  const message="先读 base.md，给我做两份成品放在根目录。分别是 简讯.docx（Word）、汇报.pptx（PPT）。不要新建其他文件。";
  for(const missing of [true,false]){
    const {seen,llm,result}=await simulate(message,({call_index})=>call_index ?
      {text:missing?"缺少资料，无法提交。":"请确认第一份交付物。"} :
      {tool_calls:[write("extra.md"),write("简讯.docx"),write("汇报.pptx")]},reviewContext(),call=>{
      if(call.tool_name==="workspace.read_file" && missing) return {status:"failed",content:{reason_code:"PATH_NOT_FOUND"}};
      if(call.tool_name==="local_notes.write") return {status:"pending_approval",content:{approval_prompt:"Confirm file."}};
    });
    assert.ok(seen.some(call=>call.tool_name==="workspace.read_file" && call.arguments.rel_path==="base.md"));
    assert.ok(llm.calls[0]!.options.tools?.some(t=>t.name==="local_notes.write"));
    assert.ok(!llm.calls[0]!.options.tools?.some(t=>t.name==="local_notes.patch"));
    assert.deepEqual(seen.filter(call=>call.tool_name==="local_notes.write").map(c=>c.arguments.rel_path),missing?[]:["简讯.docx"]);
    assert.equal(result.warnings.includes("APPROVAL_REQUIRED"),!missing);
  }
});

test("unclear directed edits permit local inspection and a question, never a proposal or execution",async()=>{
  const message="Read first.txt and second.txt. Replace 'A' with 'B'. Leave the last line as is.";
  const question="No edits submitted. Which of the two files contains the target?";
  for(const mode of ["ask","claim","missing","approval","tools"]){
    const plan=planWork(message);
    assert.equal(plan.clarifyScope,true);
    assert.equal(plan.change,false);
    assert.equal(plan.restriction,"read_only");
    const {seen,llm,result,streamed}=await simulate(message,({call_index})=>{
      if(!call_index) return {tool_calls:[read("first.txt"),read("second.txt")]};
      if(mode==="tools" && call_index===1) return {tool_calls:[reviewPatch("first.txt"),write("notes.md"),
        {tool_name:"verifier.run_script",call_id:"run",arguments:{workspace_id}}]};
      return {text:mode==="claim"?"I saved first.txt.":mode==="approval"?"Awaiting your approval.":
        mode==="missing"?"I could not read second.txt.":question};
    },reviewContext(),call=>mode==="missing" && call.arguments.rel_path==="second.txt" ?
      {status:"failed",content:{reason_code:"PATH_NOT_FOUND"}}:undefined,true);
    assert.ok(llm.calls.every(c=>!c.options.tools?.some(t=>/local_notes|verifier|research\.patch/.test(t.name))));
    assert.ok(seen.some(c=>c.tool_name==="workspace.read_file"));
    assert.ok(seen.every(c=>c.tool_name==="workspace.read_file"));
    assert.ok(result.warnings.includes("READ_ONLY_TURN"));
    assert.ok(!result.warnings.includes("APPROVAL_REQUIRED"));
    assert.doesNotMatch(result.text+streamed,/I saved|Awaiting your approval/);
    assert.match(result.text,/\?/);
    if (mode==="ask") assert.equal(result.text,question);
    if (mode==="missing") assert.match(result.text,/could not read/);
  }
  for (const ordinary of [
    "Read first.txt.","Read first.txt. How do I replace the first line?",
    "Read first.txt. Do not edit this file.","Read first.txt. Edit first.txt. Do not edit first.txt.",
    "Read a.txt and b.txt. In both files replace X with Y. Do not change any files.",
  ]){
    const {llm,result}=await simulate(ordinary,()=>({text:"No changes."}),reviewContext());
    assert.equal(planWork(ordinary).clarifyScope,false,ordinary);
    assert.ok(!llm.calls[0]?.envelope.stable_prefix.join("").includes("修改范围不明"),ordinary);
    assert.equal(result.text,"No changes.",ordinary);
  }
});

test("an unclear protected area names the missing boundary without claiming workspace permissions",async()=>{
  for(const mode of ["inspect","denied","masked"]) {
    const area=mode==="masked" ? "'do not reflect this literal'" : "reserve_zone";
    const message="Apply directions.md to post.md. Keep everything within "+area+" intact. Static review only.";
    const {result,streamed,seen,llm}=await simulate(message,({call_index})=>call_index ?
      {text:mode==="denied" ? "I could not read directions.md." :
        "The workspace is read-only. Can you enable write access?"} : {tool_calls:[read("directions.md")]},
      reviewContext(),()=>mode==="denied"?{status:"denied",content:{reason_code:"TOOL_DENIED"}}:undefined,true);
    assert.ok(llm.calls.every(c=>!c.options.tools?.some(t=>/local_notes|verifier|research\.patch/.test(t.name))));
    assert.deepEqual(seen.map(c=>c.tool_name),["workspace.read_file"]);
    assert.ok(result.warnings.includes("READ_ONLY_TURN"));
    assert.ok(!result.warnings.includes("APPROVAL_REQUIRED"));
    assert.doesNotMatch(result.text+streamed,/read-only|enable write access|do not reflect|@value/);
    assert.match(result.text,/folder, a function, a section or a field\?/);
    assert.match(result.text,/relative path/);
    assert.match(result.text,/list each location/);
    if (mode!=="masked") assert.match(result.text,/reserve_zone/);
    if (mode==="denied") {
      assert.ok(result.warnings.includes("TOOL_DENIED:workspace.read_file"));
      assert.match(result.text,/被安全策略拒绝/);
      assert.match(result.text,/could not read/);
    }
  }
});

test("a lookup can narrow a proposal only after actual table and exact single-anchor target reads",async()=>{
  for(const mode of ["matched","section","not listed","duplicate","source","no host"]){
    const instruction=mode==="section" ?
      "Read list.csv to find the target file. In the second line of that file, replace OLD with NEW. Do not edit any other line." :
      "Read the table in list.csv to identify the document. In that file only, replace OLD with NEW.";
    const {seen,result}=await simulate(instruction,({call_index})=>[
      {tool_calls:[read("list.csv"),read("a.txt")]},
      {tool_calls:[reviewPatch(mode==="source"?"list.csv":"a.txt")]},
      {text:"The lookup could not be confirmed."},
    ][Math.min(call_index,2)]!,{...reviewContext(),controlledFileReview:mode!=="no host"},call=>{
      if(call.tool_name==="local_notes.patch") return {status:"pending_approval",content:{approval_prompt:"Confirm diff."}};
      const rel_path=call.arguments.rel_path;
      const content=rel_path==="list.csv" ? "A,"+(mode==="not listed"?"ba.txt":"a.txt") :
        mode==="duplicate"?"content-a.txt content-a.txt":"content-a.txt";
      return {content:{workspace_id,rel_path,content,start_line:1,end_line:1,total_lines:1}};
    });
    const expected=mode==="matched" || mode==="section";
    assert.deepEqual(seen.filter(c=>c.tool_name==="local_notes.patch").map(c=>c.arguments.rel_path),expected?["a.txt"]:[],mode);
    assert.equal(result.warnings.includes("APPROVAL_REQUIRED"),expected,mode);
  }
});

test("counted outputs with per-file descriptions offer creation only, never a source update",async()=>{
  for(const message of [
    "根据 raw.csv 新建两份 CSV。a.csv 内只放通过的记录，b.csv 留下其余记录。不要修改原始文件。",
    "用 raw.csv 新建两个 CSV 文件。a.csv 写已发，b.csv 写未发。不要改 raw.csv。",
    "将 raw.csv 拆成两份 CSV。a.csv 保存已完成，b.csv 保存未完成。原表不得修改。",
    "从 raw.csv 做两份新 CSV。a.csv 和 b.csv 分别放已收和未收部分，保留原文件。",
  ]){
    const {result,llm,seen}=await simulate(message,({call_index})=>[
      {tool_calls:[read("raw.csv")]},{tool_calls:[write("a.csv"),write("b.csv")]},{text:"已创建两份文件。"},
    ][Math.min(call_index,2)]!,reviewContext());
    assert.ok(!llm.calls[1]!.options.tools?.some(t=>t.name==="local_notes.patch"),message);
    assert.ok(llm.calls[1]!.options.tools?.some(t=>t.name==="local_notes.write"),message);
    assert.deepEqual(seen.filter(c=>c.tool_name==="local_notes.write").map(c=>c.arguments.rel_path),["a.csv","b.csv"],message);
    assert.ok(!result.warnings.includes("WORK_INCOMPLETE"),message);
    assert.ok(!result.warnings.includes("UNSUPPORTED_COMPLETION"),message);
  }
});

test("an idle review with every full source visible offers one optional diff or accepts a question",async()=>{
  const question="两份记录给出的终点不同，请确认采用哪一份？";
  for (const action of ["propose","ask","variant","mixed"]) {
    const {llm,seen,result}=await simulate(reviewRequest,({call_index:i,options})=>{
      if(!i) return {tool_calls:destinations.map(path=>action==="variant"?
        {...read(path),arguments:{...read(path).arguments,start_line:1}}:read(path))};
      if(i===1 && action==="mixed") return {tool_calls:[reviewPatch("routes.json"),read("other.md")]};
      if(i===1 && action==="ask") return {text:question};
      if(options.tools?.some(t=>t.name==="workspace.read_file")) return {text:question};
      return {tool_calls:destinations.map(reviewPatch)};
    },reviewContext(),call=>call.tool_name==="local_notes.patch"?
      {status:"pending_approval",content:{approval_prompt:"请确认此项差异。"}}:undefined);
    assert.equal(llm.callCount,action==="mixed"?3:2);
    assert.ok(llm.calls[0]!.options.tools?.some(t=>t.name==="workspace.read_file"));
    const decision=llm.calls[1]!;
    assert.deepEqual(decision.options.tools?.map(t=>t.name),["local_notes.patch"]);
    assert.notEqual(decision.options.tool_choice,"required");
    const prompt=decision.envelope.dynamic_suffix.join("");
    for(const path of ["archive.md","notice.md",...destinations]) assert.equal(prompt.split("content-"+path).length,2);
    assert.equal(seen.filter(call=>call.tool_name==="workspace.read_file").length,action==="variant"?6:4);
    const proposed=seen.filter(call=>call.tool_name==="local_notes.patch");
    if(action==="ask" || action==="mixed") {
      assert.equal(result.text,question);
      assert.deepEqual(proposed,[]);
      assert.ok(result.warnings.includes("NO_WRITE_RECEIPT"));
    } else {
      assert.deepEqual(proposed,[reviewPatch("routes.json")]);
      assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
      assert.match(result.text,/请确认此项差异/);
    }
  }
});

test("review of multiple existing files still proposes one diff per approval and rechecks approved edits on resume",async()=>{
  const msg="Compare archive.md and notice.md. Use the effective notice. Edit routes.json and map.md in place. Keep all other fields unchanged.";
  const context=reviewContext();
  const [first,second]=destinations as [string,string];
  for(const path of [first,second]){
    const resume=path===second;
    if(resume) context.workCheckpoint!.done=[first];
    const {llm,seen,result}=await simulate(msg,({call_index:i})=>{
      if(!i && !resume) return {tool_calls:[read("archive.md"),read("map.md")]};
      return {tool_calls:resume?[reviewPatch(second)]:[reviewPatch(first),reviewPatch(second)]};
    },context,call=>{
      if(call.tool_name==="local_notes.patch") return {status:"pending_approval",content:{approval_prompt:"Review this diff."}};
      if(resume && call.arguments.rel_path===first) return {content:{workspace_id,rel_path:first,
        start_line:1,end_line:1,total_lines:1,content:"approved route"}};
    });
    assert.deepEqual(seen.filter(call=>call.tool_name==="local_notes.patch"),[reviewPatch(path)]);
    assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
    assert.match(result.text,/Review this diff/);
    assert.deepEqual(seen.filter(c=>c.tool_name==="workspace.read_file").map(c=>c.arguments.rel_path),
      ["archive.md","notice.md",first,second]);
    if(resume) {
      assert.ok(llm.calls[0]!.options.tools?.some(t=>t.name==="workspace.read_file"));
      assert.match(llm.calls[0]!.envelope.dynamic_suffix.join(""),/approved route/);
    } else assert.deepEqual(llm.calls[1]!.options.tools?.map(t=>t.name),["local_notes.patch"]);
  }
});

test("incomplete, changed or evicted review material never forces a choice between a patch and a question",async()=>{
  for (const mode of ["partial","long","evicted","new","changed","external","resume","verified","linked"]) {
    const ctx=reviewContext();
    if(mode==="resume") ctx.workCheckpoint!.done=["routes.json"];
    const msg=reviewRequest+(mode==="verified"?"还要运行测试。":mode==="linked"?"沿着引用逐级核实。":"");
    const {llm,seen}=await simulate(msg,({call_index:i})=>{
      if(mode==="evicted" && i===0) return {tool_calls:Array.from({length:47},(_,n)=>read("source-"+n+".md"))};
      if(!i || (mode==="evicted" && i===1)) {
        const target=read("map.md",1);
        return {tool_calls:mode==="new"?[target,read("fresh.md")]:mode==="external"?
          [{...target,arguments:{...target.arguments,workspace_id:"ws_other"}}]:mode==="changed"?
          [{...target,arguments:{...target.arguments,start_line:1}}]:[target]};
      }
      if(mode==="evicted" && i===2) return {tool_calls:[read("archive.md",2)]};
      return {text:"还需核实冲突记录。"};
    },ctx,call=>{
      const path=String(call.arguments.rel_path);
      if(mode==="external" && call.arguments.workspace_id==="ws_other") return {status:"denied",content:{reason_code:"SCOPE_FORBIDDEN"}};
      if(mode==="changed" && call.arguments.start_line===1) return {content:{workspace_id,rel_path:path,content:"new value",start_line:1,end_line:1,total_lines:1}};
      if(mode==="partial" && path==="notice.md") return {truncated:true,next_cursor:"line:2",
        content:{workspace_id,rel_path:path,content:"first line",start_line:1,end_line:1,total_lines:2}};
      if(mode==="long" && path==="archive.md")
        return {content:{workspace_id,rel_path:path,content:"x".repeat(9000),start_line:1,end_line:1,total_lines:1}};
    },true);
    const call=llm.calls[mode==="evicted"?2:1]!;
    assert.ok(call.options.tools?.some(t=>t.name==="workspace.read_file"),mode);
    assert.ok(!seen.some(c=>c.tool_name==="local_notes.patch"),mode);
    if(mode==="evicted"){
      assert.match(call.envelope.dynamic_suffix.join(""),/较早的资料摘录|先前已经取得/);
      assert.equal(seen.filter(c=>c.arguments.rel_path==="archive.md").length,2);
    }
  }
});

test("searching the same lines after reading a file does not push out a pending delivery",async()=>{
  const {llm,result}=await simulate("根据文档综合比较材料，创建 result.md。",({call_index:i})=>{
    if (!i) return {tool_calls:[read("source.md")]};
    if (i<3) return {tool_calls:[{...search(i),tool_name:"workspace.search_files"}]};
    if (i===3) return {tool_calls:[write("result.md")]};
    return {text:"已保存 result.md。"};
  },{},call=>call.tool_name==="workspace.search_files" ? {content:{
    workspace_id,matches:[{rel_path:"source.md",line:1,text:"content-source.md"}],
  }}:undefined);
  assert.ok(!llm.calls[3]!.options.tools?.some(t=>t.name==="workspace.search_files"));
  assert.ok(llm.calls[3]!.options.tools?.some(t=>t.name==="local_notes.write"));
  assert.equal(result.text,"已保存 result.md。");
});

test("a long chain can deliver multiple outputs beyond 32 steps or stop honestly at a fixed limit", async () => {
  for (const max of [0,32]) {
    const { result, llm, seen } = await simulate(
      "根据 start.md 依次读取每份资料指向的下一份，直至无后继，把结论写进 audit/summary.md，另存为 review.json。",
      ({call_index,options}) => {
        if (!options.tools) return {text:"未执行写入。"};
        if (call_index < 43) return {tool_calls:[read(call_index ? "part-"+call_index+".md" : "start.md")]};
        if (call_index === 43) return {tool_calls:[write("audit/summary.md"),write("review.json")]};
        return {text:"已保存两份文件。"};
      },{harnessConfig:{max_agent_steps:max}});
    assert.equal(llm.callCount,max || 45);
    assert.equal(result.warnings.includes("NO_WRITE_RECEIPT"),!!max);
    assert.equal(seen.filter(c=>c.tool_name==="local_notes.write").length,max ? 0 : 2);
    if (!max) {
      const prompt = llm.calls[43]!.envelope.dynamic_suffix.join("");
      assert.match(prompt,/content-start\.md/);
      assert.match(prompt,/content-part-42\.md/);
      assert.ok(llm.calls[43]!.options.tools?.some(t=>t.name==="local_notes.write"));
    }
  }
});

test("explicit unambiguous references save model rounds, never tool checks or delivery evidence",async t=>{
  const message = "根据 links/start.md 依次读取每份资料指向的下一份，直至无后继，把结论写进 summary.md。";
  const paths = Array.from({length:40},(_,i)=>"links/"+(i?"node-"+i:"start")+".md");
  const sizes: number[] = [];
  for (const explicit of [false,true]) {
    let i = 0;
    const {llm,result,seen} = await simulate(message,({options})=>{
      if (i<paths.length && options.tools) return {tool_calls:[read(paths[i]!)]};
      if (i++===paths.length && options.tools) return {tool_calls:[write("summary.md")]};
      return {text:"已保存 summary.md。"};
    },{workCheckpoint:{done:[],seen:[],verified:()=>true,onRead(){}}},call=>{
      if (call.tool_name!=="workspace.read_file" || call.arguments.rel_path==="summary.md") return;
      const rel_path = paths[i++]!;
      const content = "record-"+rel_path+"\n"+(paths[i] ? (explicit ? "next: " : "see: ") + paths[i] : "end");
      return {content:{workspace_id,rel_path,content:content.replace(rel_path,String(i).padStart(2,"0")),
        start_line:1,end_line:2,total_lines:2}};
    });
    assert.equal(llm.callCount,explicit ? 3 : 42);
    assert.equal(result.usage.model_calls,llm.callCount);
    assert.deepEqual(seen.filter(c=>c.tool_name==="workspace.read_file").map(c=>c.arguments.rel_path),[...paths,"summary.md"]);
    const delivery = llm.calls.at(-2)!.envelope.dynamic_suffix.join("");
    for (let j=0;j<paths.length;j++) {
      assert.ok(delivery.includes("record-"+String(j+1).padStart(2,"0")));
      assert.ok(delivery.includes(paths[j]!));
    }
    assert.equal(result.text,"已保存 summary.md。");
    sizes.push(llm.calls.reduce((size,call)=>size+JSON.stringify([call.envelope,call.options.tools]).length,0));
  }
  assert.ok(sizes[1]! < sizes[0]! / 4);
  t.diagnostic("Mock prompt and tool JSON characters, model stepping vs explicit references "+sizes.join(" / "));
});

test("each automatic reference uses a step, policy denial and cancellation stop traversal",async()=>{
  const message = "根据 start.md 依次读取每份资料指向的下一份，直至无后继。";
  for (const mode of ["limit","denied","cancel"]) {
    const abort = new AbortController();
    let i=0;
    const {result,seen}=await simulate(message,({call_index})=>!call_index ? {tool_calls:[read("start.md")]} : {text:"未读取全部。"},
      {signal:abort.signal,harnessConfig:{max_agent_steps:mode==="limit" ? 4 : 0}},call=>{
        ++i;
        if (mode==="cancel" && i===2) abort.abort();
        if (mode==="denied" && i===2) return {status:"denied",content:{reason_code:"PATH_FORBIDDEN"}};
        return {content:{workspace_id,rel_path:call.arguments.rel_path,start_line:1,end_line:1,total_lines:1,
          content:JSON.stringify({next:"item-"+i+".json"})}};
      });
    assert.deepEqual(seen.map(call=>call.arguments.rel_path),
      mode==="limit" ? ["start.md","item-1.json","item-2.json"] : ["start.md","item-1.json"]);
    if (mode==="cancel") assert.ok(result.warnings.includes("ABORTED"));
    if (mode==="denied") assert.ok(result.warnings.includes("TOOL_DENIED:workspace.read_file"));
  }
});

test("controlled test review restores only verified paths, distinguishes test coverage from execution",async()=>{
  const done=["calc.ts","calc.test.ts","old.ts"];
  const {llm,seen,result}=await simulate("请修改 calc.ts 中的算法，补充测试，然后说明结果。",()=>({text:"已核对实现和现有用例，未运行测试。"}),
    {controlledFileReview:true,workCheckpoint:{done,seen:["other.ts"],testEdit:true,
      verified:(workspace,path)=>workspace===workspace_id && path!=="old.ts",onRead(){}}});
  assert.deepEqual(seen.map(call=>call.arguments.rel_path),done.slice(0,2));
  const suffix=llm.calls[0]!.envelope.dynamic_suffix.join("");
  assert.match(suffix,/断点已核验测试修改/);
  assert.match(suffix,/content-calc\.test\.ts/);
  assert.doesNotMatch(suffix,/尚未观察到测试修改/);
  assert.deepEqual(result.warnings,[]);
});

test("multi-file work discovered at runtime retains a large read batch and progresses past the default delivery plan", async () => {
  const { llm, result } = await simulate("根据工作区的流程记录，请创建 out.md。", ({ call_index, options }) => {
    if (call_index < 10) return { tool_calls: [read("stage-"+call_index+".md")] };
    if (call_index === 10) return { tool_calls: Array.from({length:14}, (_,i) => read("item-"+i+".md")) };
    if (call_index === 11) return { text:"我没有看到后来的正文，无法交付。" };
    if (call_index === 12 && options.tools) return { tool_calls: [write("out.md")] };
    return { text:"已写入 out.md。" };
  });
  assert.equal(llm.calls[0]!.budget.max_steps,12);
  const prompt = llm.calls[11]!.envelope.dynamic_suffix.join("\n");
  assert.match(prompt,/content-stage-0\.md/);
  assert.match(prompt,/content-item-0\.md/);
  assert.match(prompt,/content-item-13\.md/);
  assert.match(prompt,/正文的文件共 24 份/);
  assert.ok(llm.calls[12]?.options.tools?.length);
  assert.equal(result.text,"已写入 out.md。");
  assert.ok(!result.warnings.includes("NO_WRITE_RECEIPT"));
});

test("a repeated initial read does not remove subsequent reads from a dependent multi-step delivery", async () => {
  const { llm, result, seen } = await simulate("按工作区中的依赖线索逐级核对，最后创建 result.md。", ({call_index, options}) => {
    if (call_index <= 1) return {tool_calls:[read("seed.md",call_index)]};
    if (call_index < 22 && options.tools?.some(t => t.name === "workspace.read_file")) {
      return {tool_calls:[read("node-"+call_index+".md")]};
    }
    if (call_index === 22 && options.tools) return {tool_calls:[write("result.md")]};
    return {text:"已写入 result.md。"};
  });
  assert.equal(llm.calls.length,24);
  assert.match(llm.calls[2]!.envelope.dynamic_suffix.join(""), /已跳过相同读取/);
  assert.match(llm.calls[22]!.envelope.dynamic_suffix.join(""), /content-seed\.md/);
  assert.equal(seen.filter(t => t.arguments.rel_path === "seed.md").length,1);
  assert.equal(result.text,"已写入 result.md。");
});

test("explicit in-place instructions keep patch tools while a command ban suppresses the verifier", async () => {
  const { llm, result, seen } = await simulate(
    "Consult the spec and apply it to the following files. Make minimal edits in place. Do not run any commands.",
    ({call_index}) => [
      {tool_calls:[read("policy.md")]},
      {tool_calls:[read("helper.ts")]},
      {tool_calls:[{call_id:"edit",tool_name:"local_notes.patch",arguments:{ workspace_id,rel_path:"helper.ts",
        target_text:"content-helper.ts",replacement_text:"saved" }}]},
      {text:"Updated helper.ts. No commands executed."},
    ][call_index]!, {}, undefined, true);
  assert.equal(llm.calls[0]!.budget.max_steps,20);
  assert.ok(llm.calls.every(c=>!c.options.tools?.some(t=>t.name==="verifier.run_script")));
  assert.ok(llm.calls[2]!.options.tools?.some(t=>t.name==="local_notes.patch"));
  assert.match(llm.calls[0]!.envelope.stable_prefix.join(""),/只改要求的目标/);
  assert.ok(seen.some(c=>c.call_id === "edit"));
  assert.equal(result.text,"Updated helper.ts. No commands executed.");
});

test("duplicate reads never force an early answer with a pending create or a partially delivered request", async () => {
  for (const partial of [false,true]) {
    const { result, llm, seen } = await simulate(partial
      ? "根据 orders.csv 汇总数据，创建 rows.md 和 stats.json。" : "根据 orders.csv 汇总数据，生成 stats.json。",
      ({call_index,options}) => {
        if (!call_index) return {tool_calls:partial ? [write("rows.md"),read("orders.csv")] : [read("orders.csv")]};
        if (call_index <= 2) return {tool_calls:[read("orders.csv",call_index)]};
        if (call_index === 3 || !options.tools?.some(t=>t.name==="local_notes.write")) {
          return {text:"<｜｜DSML｜｜ calls>fake"};
        }
        if (call_index === 4) return {tool_calls:[write("stats.json")]};
        return {text:"已生成所需文件。"};
      });
    assert.deepEqual(llm.calls[3]!.options.tools?.map(t=>t.name),["local_notes.write"]);
    assert.deepEqual(llm.calls[4]!.options.tools?.map(t=>t.name),["local_notes.write"]);
    assert.equal(seen.filter(call=>call.arguments.rel_path==="orders.csv").length,1);
    assert.ok(llm.calls.every(c=>!c.envelope.dynamic_suffix.some(line=>line.includes("未收到写入回执的路径") && line.includes("orders.csv"))));
    assert.equal(result.text,"已生成所需文件。");
    assert.ok(!result.warnings.includes("TOOL_ARGS_INVALID:unstructured"));
  }
});

test("a rejected sum draft stays pending until the corrected target is written and verified",async()=>{
  const message="Group logs.tsv by station and sum delta and net. Write stats.json as {station:[sum(net),sum(delta)]}. Write top.txt with the station name.";
  const totals=["delta","net"].map(sum=>({tool_name:"workspace.aggregate",call_id:sum,
    arguments:{workspace_id,rel_path:"logs.tsv",group_by:"station",sum}}));
  const draft=(content:string)=>({...write("stats.json"),arguments:{...write("stats.json").arguments,content}});
  const correct='{"A":[7,12]}';
  for (const mode of ["fixed","unresolved","pending","failed","mismatch","unverified"]) {
    const {result,seen,llm}=await simulate(message,({call_index:i})=>{
      if (!i) return {tool_calls:totals};
      if (i===1) return {tool_calls:[draft('{"A":[7,11]}'),write("top.txt")]};
      if (i===2 && mode!=="unresolved") return {tool_calls:[draft(correct),write("top.txt")]};
      return {text:"Done."};
    },reviewContext(),call=>{
      if (call.tool_name==="workspace.aggregate") return {content:{...call.arguments,rows:2,selected:2,complete:true,
        content_version:"v1",groups:[{group:"A",count:2,sum:call.arguments.sum==="delta"?12:7}]}};
      if (call.arguments.rel_path!=="stats.json") return;
      if (call.tool_name==="local_notes.write") {
        if (mode==="pending") return {status:"pending_approval",content:{approval_prompt:"Confirm file."}};
        if (mode==="failed") return {status:"failed",content:{reason_code:"PATH_NOT_FOUND"}};
      }
      if (call.tool_name==="workspace.read_file") return {truncated:mode==="unverified",
        content:{workspace_id,rel_path:"stats.json",start_line:1,end_line:1,total_lines:1,content:mode==="mismatch"?"{}":correct}};
    });
    assert.match(llm.calls[2]!.envelope.dynamic_suffix.join("\n"),/分组数值与全表求和结果不符/);
    const writes=seen.filter(c=>c.tool_name==="local_notes.write");
    assert.deepEqual(writes.filter(c=>c.arguments.rel_path==="stats.json").map(c=>c.arguments.content),
      mode==="unresolved"?[]:[correct],mode);
    if (mode==="unresolved") assert.equal(writes.length,0);
    if (mode==="fixed") assert.deepEqual(writes.map(c=>c.arguments.rel_path),["stats.json","top.txt"]);
    assert.equal(result.warnings.includes("SOURCE_CHECK_PENDING"),mode!=="fixed",mode);
    if (mode==="mismatch") assert.ok(result.warnings.includes("WRITE_READBACK_MISMATCH"));
    if (mode==="pending") assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
  }
});

test("repeated reads cannot force an answer before a requested verifier proposal", async () => {
  const { result, llm } = await simulate("请修改 app.ts 并运行测试。",({call_index})=>[
    {tool_calls:[write("app.ts")]},
    {tool_calls:[read("app.ts")]},
    {tool_calls:[{call_id:"verify",tool_name:"verifier.run_script",arguments:{workspace_id}}]},
  ][call_index]!,{},call=>call.call_id==="verify" ? {status:"pending_approval",content:{approval_prompt:"请确认测试。"}} : undefined,true);
  assert.ok(llm.calls[2]?.options.tools?.some(t=>t.name==="verifier.run_script"));
  assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
  assert.match(result.text,/请确认测试/);
});

test("approval fallback describes a verifier run without exposing raw preview fields or repeating the prefix",async()=>{
  for (const verifier of [true,false]) {
    const call=verifier?{call_id:"verify",tool_name:"verifier.run_script",arguments:{workspace_id,runner:"node_test",rel_path:"tests.mjs"}}:
      write("summary.md");
    const {result,seen}=await simulate(verifier?"请运行测试。":"创建 summary.md。",()=>({tool_calls:[call]}),{},()=>({
      status:"pending_approval",content:{reason_code:"APPROVAL_REQUIRED",approval_prompt:" ",
        prompt:"raw tool text",command_preview:"raw command",script_preview:"raw script"},
    }),true);
    assert.deepEqual(seen,[call]);
    assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
    assert.ok(result.trace?.some(t=>t.tool_name===call.tool_name && t.status==="pending_approval"));
    assert.equal(result.text.split("操作需要人工确认后才能继续").length,2);
    assert.doesNotMatch(result.text,/raw|已执行|已运行/);
    assert.match(result.text,verifier?/项目目录、脚本和命令.*当前用户权限.*仅授权本次运行/:/核对本次操作的目标和内容/);
  }
});

test("a false file total gets an answer-only correction with exact paths and per-file receipt counts", async () => {
  const paths = ["schema.ts","view.ts","filter.ts","api.ts"];
  const { llm, result, streamed } = await simulate("请重构当前项目代码。", ({ call_index }) => [
    { tool_calls: [read("rules.md")] },
    { tool_calls: paths.map(path => write(path)) },
    { text:"已更新这两个文件，另两份未改。" },
    { text:"已修改四个文件，未运行测试。" },
  ][call_index]!);
  const prompt = llm.calls.at(-1)!.envelope.dynamic_suffix.join("\n");
  assert.ok(prompt.indexOf("写入回执共 4 个不同文件") > prompt.lastIndexOf("磁盘当前内容"));
  assert.match(prompt,/schema\.ts（本轮写入 1 次/);
  assert.match(prompt,/content-rules\.md/);
  assert.equal(llm.calls.at(-1)?.options.tools,undefined);
  assert.equal(result.text,"已修改四个文件，未运行测试。");
  assert.doesNotMatch(streamed,/两个文件/);
});

test("an unnamed numeric goal cannot be closed over SSE after one receipt, even at a hard limit", async () => {
  const {result,llm,streamed} = await simulate("请在工作区创建两份独立的文档，名称自定。",({call_index})=>
    !call_index ? {tool_calls:[write("one.md")]} : {text:"两份都已成功保存。"},
    {harnessConfig:{max_agent_steps:2}});
  assert.equal(llm.callCount,2);
  assert.ok(result.warnings.includes("WORK_INCOMPLETE"));
  assert.doesNotMatch(streamed + result.text,/两份都已成功保存/);
  assert.match(result.text,/至少 2 个文件/);
});

test("the stream checks each asserted action even when a real read and an access refusal are present",async()=>{
  const {result,streamed}=await simulate("根据 brief.md 写入 out.md，若不能写入请告知原因和下一次会议日期。",({call_index})=>
    !call_index?{tool_calls:[read("brief.md")]}:{text:"已完成阅读。文档写明下次会议是周一。本轮仅有只读权限。结果已保存。"},
    {fileReadOnly:true},call=>call.tool_name==="workspace.read_file"?{
      content:{workspace_id,rel_path:"brief.md",content:"下次会议是周一",start_line:1,end_line:1,total_lines:1}
    }:undefined);
  assert.ok(result.warnings.includes("UNSUPPORTED_COMPLETION"));
  assert.doesNotMatch(streamed+result.text,/结果已保存/);
  assert.match(result.text,/只读权限/);
  assert.match(result.text,/会议是周一/);
});

test("four consecutive redundant reads pause a stalled delivery without inventing a receipt", async () => {
  const {result,llm,seen} = await simulate("请根据 source.md 创建 out.md。",({call_index})=>
    ({tool_calls:[read("source.md",call_index)]}));
  assert.equal(llm.callCount,5);
  assert.equal(seen.length,1);
  assert.ok(result.warnings.includes("WORK_INTERRUPTED"));
  assert.ok(result.warnings.includes("NO_WRITE_RECEIPT"));
  assert.doesNotMatch(result.text,/成功|已创建/);
});

test("a successful read of the same target resolves the notice but cannot hide a separate denial", async () => {
  for (const sameTarget of [true,false]) {
    const { result } = await simulate("对比工作区中的说明。", ({call_index}) => [
      { tool_calls: [read("sample.md",1)] },
      { tool_calls: [read(sameTarget ? "sample.md" : "other.md",2)] },
      { text: "已读取授权材料。" },
    ][call_index]!, {}, call => call.call_id.endsWith("1") ? { status:"denied", content: { reason_code:"SCOPE_FORBIDDEN" } } : undefined);
    assert.equal(result.text.includes("被安全策略拒绝"),!sameTarget);
    assert.ok(result.warnings.includes("TOOL_DENIED:workspace.read_file"));
    assert.deepEqual(result.trace!.filter(row => row.tool_name === "workspace.read_file").map(r=>r.status), ["denied","success"]);
  }
});

test("missing table inputs can switch to discovery, real permission denials remain terminal", async () => {
  const table = (rel_path: string) => ({ call_id: rel_path, tool_name:"workspace.aggregate", arguments:{ workspace_id, rel_path, sum:"qty" } });
  for (const code of ["PATH_NOT_FOUND","PATH_FORBIDDEN"]) {
    const { llm, result } = await simulate("统计工作区销量表 orders.csv，写入 out.json。", ({call_index}) => [
      {tool_calls:[table("bad.csv"),table("another.csv")]},
      {tool_calls:[{call_id:"locate",tool_name:"workspace.list_files",arguments:{workspace_id}}]},
      {tool_calls:[table("sub/orders.csv")]},
      {tool_calls:[write("out.json")]},
      {text:"已写入 out.json。"},
    ][call_index]!, {}, call => call.tool_name !== "workspace.aggregate" ? undefined :
      call.call_id === "sub/orders.csv" ? {content:{complete:true,groups:[{sum:7}]}} : {status:"denied",content:{reason_code:code}});
    assert.equal(result.warnings.includes("TOOL_DENIED_REPEATED"),code === "PATH_FORBIDDEN");
    if (code === "PATH_FORBIDDEN") assert.equal(llm.callCount,1);
    else {
      assert.equal(result.text,"已写入 out.json。");
      assert.ok(llm.calls[1]!.options.tools?.some(tool => tool.name === "workspace.list_files"));
      assert.ok(!llm.calls[1]!.options.tools?.some(tool => tool.name === "workspace.aggregate"));
    }
  }
});

test("a read-only question and a run refusal reject even unsolicited tool calls", async () => {
  const { llm, result, seen } = await simulate("读取 calc.ts，不要执行测试。", ({call_index}) => [
    {tool_calls:[write("intruder.md"),{call_id:"run",tool_name:"verifier.run_script",arguments:{workspace_id}}]},
    {text:"已完成审查，未执行测试。"},
  ][call_index]!, {}, undefined, true);
  assert.deepEqual(seen.map(c=>c.tool_name),["workspace.read_file"]);
  assert.ok(!llm.calls[0]!.options.tools?.some(tool=>/local_notes|verifier/.test(tool.name)));
  assert.ok(result.warnings.includes("READ_ONLY_TURN"));
  assert.equal(result.text,"已完成审查，未执行测试。");
});

test("an early answer with a missing input reopens tools once, hides the bad draft and keeps both sources", async () => {
  const { llm, result, seen, streamed } = await simulate("请综合比较 old.md 和 new.md 中的差异。", ({ call_index }) => [
    { tool_calls: [read("old.md")] }, { text: "仅凭老版断定无变化。" },
    { tool_calls: [read("new.md")] }, { text: "两版数据不同。" },
  ][call_index]!);
  assert.equal(llm.callCount,4);
  assert.equal(result.text,"两版数据不同。");
  assert.doesNotMatch(streamed,/仅凭老版/);
  assert.match(llm.calls[2]!.envelope.dynamic_suffix.join("\n"), /尚未取到.*new\.md/);
  assert.deepEqual(seen.map(c=>c.arguments.rel_path), ["old.md","new.md"]);
});

test("an early file handover can fill a missing output without creating extras or repeating a restored append", async () => {
  const previouslyDone = ["one.md"];
  const { result, llm, seen, streamed } = await simulate("请创建 one.md 和 two.md。", ({ call_index }) => [
    { text: "已创建两份文件。" },
    { tool_calls: [write("one.md","append"), write("extra.md"), write("two.md")] },
    { text: "两份均已保存。" },
  ][call_index]!, { workCheckpoint: { done: previouslyDone, seen: [], verified: () => true, onRead() {} } });
  assert.equal(llm.callCount,3);
  assert.equal(result.text,"两份均已保存。");
  assert.ok(result.warnings.includes("DUPLICATE_WRITE_SKIPPED"));
  assert.ok(result.warnings.includes("OFF_TARGET_WRITE_SKIPPED"));
  assert.deepEqual(seen.map(c => c.call_id),["write_two.md","verify_write_1"]);
  assert.doesNotMatch(streamed,/已创建两份/);
});

test("a bare delivery name never inherits the sibling artifact's directory", async () => {
  const { result, seen } = await simulate("请生成两份交付物：reports/notes.md 和 summary.json。", ({ call_index }) => [
    {tool_calls:[write("reports/notes.md"),write("reports/summary.json")]},
    {text:"两份都已写入。"},
    {tool_calls:[write("summary.json")]},
    {text:"已创建两份文件。"},
  ][call_index]!);
  assert.ok(result.warnings.includes("OFF_TARGET_WRITE_SKIPPED"));
  assert.ok(!result.warnings.includes("WORK_INCOMPLETE"));
  assert.deepEqual(seen.filter(c=>c.tool_name==="local_notes.write").map(c=>c.arguments.rel_path),
    ["reports/notes.md","summary.json"]);
});

test("project edits do not relocate a separately named artifact into a visited subdirectory", async () => {
  const paths = ["config/a.json","config/b.json"];
  const { result, llm, seen } = await simulate("请把 config/a.json、config/b.json 原地修改；另建一份变更报告 summary.json。",({call_index})=>[
    {tool_calls:paths.map(path=>read(path))},
    {tool_calls:paths.map(path=>({call_id:path,tool_name:"local_notes.patch",arguments:{
      workspace_id,rel_path:path,target_text:"content-"+path,replacement_text:"saved",
    }}))},
    {tool_calls:[write("config/summary.json")]},
    {tool_calls:[write("summary.json")]},
    {text:"已修改两个文件，并创建了 summary.json。"},
  ][call_index]!);
  assert.equal(llm.callCount,5);
  assert.ok(result.warnings.includes("OFF_TARGET_WRITE_SKIPPED"));
  assert.equal(result.text,"已修改两个文件，并创建了 summary.json。");
  assert.deepEqual(seen.filter(c=>c.tool_name==="local_notes.write").map(c=>c.arguments.rel_path),["summary.json"]);
});

test("after receipt, skip a redundant whole-file patch and an unchanged input aggregate", async () => {
  const table = {call_id:"sum",tool_name:"workspace.aggregate",arguments:{workspace_id,rel_path:"input.csv",sum:"price"}};
  const { result, llm, seen } = await simulate("汇总 input.csv，创建 report.md。",({call_index})=>[
    {tool_calls:[table]},
    {tool_calls:[write("report.md")]},
    {tool_calls:[{...table,call_id:"again"},{call_id:"no-op",tool_name:"local_notes.patch",arguments:{
      workspace_id,rel_path:"report.md",target_text:"before",replacement_text:"saved",
    }}]},
    {text:"已创建 report.md。"},
  ][call_index]!,{workCheckpoint:{done:[],seen:[],verified:()=>true,onRead(){}}},
  call=>call.tool_name==="workspace.aggregate" ? {content:{...table.arguments,complete:true,groups:[{sum:3}]}} : undefined);
  assert.match(llm.calls[2]!.envelope.dynamic_suffix.join(""),/磁盘当前内容[\s\S]*saved/);
  assert.deepEqual(seen.map(c=>c.call_id),["sum","write_report.md","verify_write_1"]);
  assert.ok(result.warnings.includes("DUPLICATE_WRITE_SKIPPED"));
  assert.equal(result.text,"已创建 report.md。");
});
test("a read-back cannot substantiate test success, including over SSE", async () => {
  const { result, llm, streamed } = await simulate("请创建 helper.ts 文件并运行测试。", ({ call_index }) => call_index
    ? { text: "所有 37 项测试通过。" + "哈哈".repeat(300) } : { tool_calls: [write("helper.ts")] });
  assert.equal(llm.callCount,2);
  assert.match(result.text,/helper\.ts.*没有测试或构建通过的执行回执/);
  assert.doesNotMatch(streamed + result.text, /37 项测试/);
});

test("a transient upstream failure can retry the model once, not the completed write or billing errors", async () => {
  for (const status of [503,402]) {
    const { result, llm, seen } = await simulate("请创建 helper.ts 文件。", ({ call_index }) => {
      if (!call_index) return { tool_calls: [write("helper.ts")] };
      if (call_index === 1) throw new LlmGatewayError("UPSTREAM_ERROR","upstream",{status});
      return { text:"已创建 helper.ts，未执行测试。" };
    });
    assert.deepEqual(seen.map(c=>c.call_id),["write_helper.ts","verify_write_1"]);
    assert.equal(llm.callCount, status === 503 ? 3 : 2);
    assert.equal(result.warnings.includes("WORK_MODEL_RETRY"),status === 503);
    assert.equal(result.warnings.includes("LLM_ERROR:UPSTREAM_ERROR"),status === 402);
  }
});

test("a malformed closing response after verified delivery gets one answer-only step without replay", async () => {
  const { result, llm, streamed, seen } = await simulate("请创建 report.md 文件。", ({ call_index, options }) => {
    if (!call_index) return { tool_calls: [write("report.md")] };
    return { text:options.tools ? "<tool_call>do not replay" : "已保存 report.md。" };
  });
  assert.equal(llm.callCount,3);
  assert.equal(llm.calls[2]!.options.tools,undefined);
  assert.match(llm.calls[2]!.envelope.dynamic_suffix.join(""),/收尾格式不完整/);
  assert.doesNotMatch(streamed + result.text,/replay/);
  assert.deepEqual(seen.map(c => c.call_id),["write_report.md","verify_write_1"]);
  assert.deepEqual(result.warnings,["WORK_SUMMARY_RETRY"]);
});

test("call markup accepts provider separators but does not swallow explanations, quotes and code examples",()=>{
  for (const label of ["tool call","TOOL_CALL","Tool-Call","tool  calls","FUNCTION Call","Function-Calls",
    "｜｜DSML｜｜ tool calls","||DSML|| invoke"]) {
    assert.ok(unstructuredCall("<"+label+">\n{\"name\":\"no-execution\"}\n</"+label+">"),label);
  }
  for (const text of [
    "The tag <tool call> is a label.","<tool_call> 是个标签。","文件原文是“<tool-call>”。",
    "This explains \x60<function_call>\x60.","> <tool call>\n> {}\n> </tool call>",
    "语法示例\n\x60\x60\x60xml\n<tool call>\n{}\n</tool call>\n\x60\x60\x60",
    "Example:\n~~~\nlocal_notes.write: create fake.md\n~~~",
  ]) assert.equal(unstructuredCall(text),false,text);
  assert.ok(unstructuredCall("示例如下\n~~~\n<tool call>\n~~~\n<TOOL CALL>{}</TOOL CALL>"));
});

test("an approved open edit keeps a review opportunity before closing and never replays a leaked payload",async()=>{
  const path="event.txt";
  const message="核实活动的变更和审批意见，若条件齐全，更新 event.txt，保留原格式。不需要额外文件。";
  for (const mode of ["last","native","repeat","markup"]) {
    const {llm,result,seen,streamed}=await simulate(message,({call_index:i})=>{
      if (i<2 || i===2 && mode==="repeat") return {tool_calls:[read(path,i)]};
      if (i===2 && mode==="native") return {tool_calls:[{call_id:"native",tool_name:"local_notes.patch",
        arguments:{workspace_id,rel_path:path,target_text:"content-event.txt",replacement_text:"updated"}}]};
      return {text:'<tOoL cAlL>\n{"path":"wrong.md","old_text":"text","new_text":"invented"}\n</tOoL cAlL>'};
    },{controlledFileReview:true,workCheckpoint:{done:[path],seen:[path],verified:()=>true,onRead(){}},
      harnessConfig:{max_agent_steps:mode==="last" ? 3 : 0}},
    call=>call.tool_name==="local_notes.patch" ? {status:"pending_approval"} : undefined);
    assert.equal(llm.callCount,mode==="repeat"?4:3,mode);
    assert.equal(!!llm.calls[2]!.options.tools,mode!=="last",mode);
    if (mode==="repeat") assert.equal(llm.calls[3]!.options.tools,undefined);
    assert.equal(result.warnings.includes("WORK_INCOMPLETE"),mode!=="native");
    assert.equal(result.warnings.includes("TOOL_ARGS_INVALID:unstructured"),mode!=="native");
    assert.equal(result.warnings.includes("APPROVAL_REQUIRED"),mode==="native");
    const firstRead=mode==="last" ? "read_event.txt0" : "inspect_edit_0";
    assert.deepEqual(seen.map(c=>c.call_id),mode==="native"?[firstRead,"native"]:[firstRead]);
    assert.doesNotMatch(streamed+result.text,/tOoL cAlL|invented|wrong.md/);
  }
});

test("an unsubmitted resume patch cannot be counted as a duplicate or be satisfied by a later read",async()=>{
  const path="shift.txt";
  const message="请修改 shift.txt 中的两处标记，保留原格式。";
  const next:ToolCall={call_id:"update",tool_name:"local_notes.patch",
    arguments:{workspace_id,rel_path:path,target_text:"morning",replacement_text:"evening"}};
  for (const kind of ["partial","failed","denied","foreign","retry","genuine-replay"]) {
    const {result,streamed,seen}=await simulate(message,({call_index:i})=>{
      if (!i || i===2 && kind==="retry") return {tool_calls:[next]};
      if (i===1) return {tool_calls:[{...read(path),arguments:{workspace_id,rel_path:path,start_line:1}}]};
      return {text:"两处都已按要求修改。"};
    },{controlledFileReview:true,workCheckpoint:{done:[path],verified:()=>true,seen:[path],onRead(){},
      repeatedPatch:()=>kind==="genuine-replay"}},call=>{
      if (call.tool_name==="local_notes.patch") return {status:"pending_approval"};
      const first=call.call_id==="inspect_edit_0";
      return {status:first && (kind==="denied" || kind==="failed") ? kind : "success",
        truncated:first && kind!=="foreign",content:{rel_path:path,workspace_id:first && kind==="foreign"?"other":workspace_id,
        start_line:1,end_line:1,total_lines:1,content:"morning"}};
    });
    assert.equal(result.warnings.includes("DUPLICATE_WRITE_SKIPPED"),kind==="genuine-replay",kind);
    assert.equal(result.warnings.includes("SOURCE_CHECK_PENDING"),kind!=="genuine-replay",kind);
    assert.equal(seen.filter(c=>c.tool_name==="local_notes.patch").length,kind==="retry"?1:0,kind);
    if(kind==="retry") assert.ok(result.warnings.includes("APPROVAL_REQUIRED"));
    else if (kind!=="genuine-replay") {
      assert.ok(result.warnings.includes("WORK_INCOMPLETE"),kind);
      assert.doesNotMatch(streamed+result.text,/两处都已按要求修改/);
    }
  }
});

test("only an unresolved truncation marks the final answer after a verified write",async()=>{
  for (const recovered of [true,false]) {
    const replies=new MockLlmGateway({replies:[
      {tool_calls:[write("report.md")]},{text:"未完成的草稿"},{text:recovered?"已保存 report.md。":"再次截断"},
    ]});
    const {result,seen,streamed}=await simulate("请创建 report.md 文件。",()=>({}),{
      llm:{async generate(...args) {
        const reply=await replies.generate(...args);
        return {...reply,output_truncated:replies.callCount===2 || (replies.callCount===3 && !recovered)};
      }},
    });
    assert.equal(replies.callCount,3);
    assert.equal(replies.calls[2]!.options.tools,undefined);
    assert.deepEqual(seen.map(c=>c.call_id),["write_report.md","verify_write_1"]);
    assert.ok(result.warnings.includes("WORK_SUMMARY_RETRY"));
    assert.equal(result.warnings.includes("OUTPUT_TRUNCATED"),!recovered);
    assert.equal(result.warnings.includes("WORK_INTERRUPTED"),!recovered);
    assert.doesNotMatch(streamed+result.text,/未完成的草稿|再次截断/);
    if (recovered) assert.equal(result.text,"已保存 report.md。");
  }
});

test("after an approved checkpoint and a repeated read, malformed closing text gets only a tool-free retry inside the cap",async()=>{
  for (const max of [0,3]){
    const {result,llm,seen,streamed}=await simulate("请修改 guide.md 第一段。",({call_index})=>{
      if (call_index<2) return {tool_calls:[read("guide.md",call_index)]};
      if (call_index===2) return {text:'<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="local_notes.write">unsafe.md</｜｜DSML｜｜ invoke>'};
      return {text:"已核对 guide.md 的修改。"};
    },{workCheckpoint:{done:["guide.md"],seen:[],verified:()=>true,onRead(){}},harnessConfig:{max_agent_steps:max}});
    assert.equal(llm.callCount,max || 4);
    assert.deepEqual(seen.map(call=>call.tool_name),["workspace.read_file"]);
    for(const call of llm.calls.slice(2)) {
      assert.equal(call.options.tools,undefined);
      assert.doesNotMatch(call.envelope.dynamic_suffix.join(""),/unsafe\.md|DSML/);
    }
    assert.doesNotMatch(streamed+result.text,/unsafe\.md|DSML/);
    assert.equal(result.warnings.includes("WORK_SUMMARY_RETRY"),!max);
    assert.equal(result.warnings.includes("TOOL_ARGS_INVALID:unstructured"),!!max);
  }
});

test("an unfinished resume cannot end with prose, duplicate writes, new targets or a phantom approval",async()=>{
  const path = "guide.md";
  const patch = (rel_path: string): ToolCall => ({call_id:"fix",tool_name:"local_notes.patch",
    arguments:{ workspace_id, rel_path, target_text:"content-guide.md", replacement_text:"new" }});
  const variants = [
    { text:"这一项也已经写入了。" }, {tool_calls:[write(path,"append")]}, {tool_calls:[patch("other.md")]},
    {tool_calls:[patch(path),patch(path)]}, {tool_calls:[patch(path)]},
  ];
  for (const retry of variants) {
    const {llm,result,seen,streamed} = await simulate("请修改 guide.md 第一段。",({call_index})=>{
      if (call_index < 2) return {tool_calls:[read(path,call_index)]};
      if (call_index === 2) return {text:"尚有一处修订未落盘。等待你的批准。"};
      return retry;
    }, {controlledFileReview:true,workCheckpoint:{
      done:[path],seen:[],verified:()=>true,onRead(){},repeatedPatch:()=>true,
    }});
    assert.equal(llm.callCount,4);
    assert.equal(llm.calls[2]!.options.tools,undefined);
    assert.deepEqual(llm.calls[3]!.options.tools?.map(t=>t.name),["local_notes.patch"]);
    assert.ok(result.warnings.includes("WORK_INCOMPLETE"));
    assert.ok(!result.warnings.includes("APPROVAL_REQUIRED"));
    assert.match(result.text,/没有待审批.*断点继续/);
    assert.doesNotMatch(streamed+result.text,/等待你的批准|也已经写入/);
    assert.deepEqual(seen.map(t=>t.tool_name),["workspace.read_file"]);
  }
});

test("only complete, verified Office receipts and literal owner exclusions can skip the extra review",async()=>{
  const user="生成 a.docx 和 b.pptx。不要包含原始备注。";
  const text="两份文档已保存。按要求，原始备注没有写入。未打开 Office 检查版式。";
  for(const [message,answer,verified,clear] of [
    [user,text,true,true],
    ["Create a.docx and b.pptx. Do not include raw remarks.","Documents saved. I omitted raw remarks.",true,true],
    [user,text,false,false],
    [user,text.replace("原始备注","附录和原始备注"),true,false],
    [user,text.replace("原始备注","附录、原始备注"),true,false],
    [user,text.replace("原始备注",""),true,false],
    [user+"但第二份须包含原始备注。",text,true,false],
    ["Create a.docx and b.pptx. Omit Appendix. Include appendix in a.docx.","I omitted Appendix.",true,false],
    [user,text+"部分章节没有写入。",true,false],
  ] as const){
    const {result,llm}=await simulate(message,({call_index})=>!call_index ?
      {tool_calls:[write("a.docx"),write("b.pptx")]} : {text:call_index===1?answer:"{}"},
    {workCheckpoint:{done:[],seen:[],verified:()=>verified,onRead(){}}},
    call=>call.tool_name==="local_notes.write"?{status:"success",content:{workspace_id,
      rel_path:call.arguments.rel_path,auto_approved:true,bytes_written:32,package_verified:true}}:undefined);
    assert.equal(llm.callCount,clear?2:3,answer+" "+JSON.stringify(result.warnings));
    assert.equal(result.warnings.includes("WORK_REVIEW_PENDING"),!clear,answer);
    assert.equal(result.warnings.includes("WORK_SCOPE_REVIEW"),!clear,answer);
  }
});

test("a later Office name can be reconciled only by an exact verified new package before scope review",async()=>{
  const user="生成 main.docx。演示版 deck.pptx 只提供摘要。";
  const draft="已保存两份文档。附录属于另一组材料，未写入。";
  for (const mode of ["matched","wrong name","unverified","text only","additional","uncertain"]){
    const message=mode==="additional"?user+" 另有一个 side.docx。":user;
    const {result,llm}=await simulate(message,({call_index})=>[
      {tool_calls:[write("main.docx"),write(mode==="wrong name"?"other.pptx":"deck.pptx")]},
      {text:draft},
      {text:mode==="uncertain"?"{}":'{"checks":[{"id":0,"scope":"excluded","basis":"附录属于另一组材料"}]}'},
    ][Math.min(call_index,2)]!,{workCheckpoint:{done:[],seen:[],verified:()=>mode!=="unverified",onRead(){}}},
    call=>call.tool_name==="local_notes.write"?{status:"success",content:{workspace_id,
      rel_path:call.arguments.rel_path,auto_approved:true,bytes_written:32,package_verified:mode!=="text only"}}:undefined);
    assert.equal(llm.callCount,mode==="matched" || mode==="uncertain"?3:2,mode);
    assert.equal(result.warnings.includes("WORK_REVIEW_PENDING"),mode!=="matched",mode);
    if (mode==="matched") assert.equal(result.text,draft);
  }
});

test("scope review stays inside the step ceiling, never leaks classification text or executes review output",async()=>{
  const message="Create notes.md with the meeting date.";
  const draft="An optional appendix was not included.";
  for(const mode of ["excluded","unknown","reasoning","limited","no budget","tool"]){
    const {llm,result,seen,streamed}=await simulate(message,({call_index,budget})=>{
      if(!call_index) return {tool_calls:[write("notes.md")]};
      if(call_index===1) return {text:draft};
      if(mode==="tool") return {tool_calls:[write("other.md")]};
      if(mode==="reasoning") return {text:"",reasoning:"budget limit",output_tokens:budget.max_output_tokens};
      return {text:JSON.stringify({checks:[{id:0,scope:mode==="limited"?"excluded":mode,basis:"optional appendix"}]})};
    },{workCheckpoint:{done:[],seen:[],verified:()=>true,onRead(){}},
      harnessConfig:{max_agent_steps:mode==="no budget"?2:mode==="limited"?3:0}});
    assert.equal(llm.callCount,mode==="no budget"?2:3,mode);
    assert.deepEqual(seen.map(t=>t.call_id),["write_notes.md","verify_write_1"]);
    assert.doesNotMatch(streamed+result.text,/checks|other\.md/);
    assert.doesNotMatch(streamed,/optional appendix/);
    if(mode==="excluded" || mode==="limited") assert.equal(result.text,draft);
    assert.ok(!result.warnings.includes("REASONING_LIMIT_RETRY"));
    assert.equal(result.warnings.includes("WORK_REVIEW_PENDING"),mode!=="excluded" && mode!=="limited",mode);
  }
});

test("a last-turn or automatic write does not reopen edits to repair an unfinished handover",async()=>{
  for (const controlledFileReview of [true,false]) {
    const {llm,result,streamed,seen} = await simulate("请修改 guide.md 第一段。",({call_index})=>
      !call_index ? {tool_calls:[read("guide.md")]} : {text:"Another patch is still pending approval."},
      {controlledFileReview,workCheckpoint:{done:["guide.md"],seen:[],verified:()=>true,onRead(){}},
        harnessConfig:{max_agent_steps:controlledFileReview ? 2 : 0}});
    assert.equal(llm.callCount,2);
    assert.equal(seen.length,1);
    assert.ok(result.warnings.includes("WORK_INCOMPLETE"));
    assert.doesNotMatch(streamed+result.text,/pending approval/);
  }
});

test("an incomplete delivery can recover two plain-text requests with a fresh native call only", async () => {
  const { result, llm, seen, streamed } = await simulate("请根据 brief.md 创建 one.md 和 two.md。", ({call_index}) => [
    {tool_calls:[read("brief.md")]},
    {tool_calls:[write("one.md")]},
    {text:'现在写入。\n<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="local_notes.write">bad.md</｜｜DSML｜｜ invoke>'},
    {text:"local_notes.write: create wrong.md"},
    {tool_calls:[write("two.md")]},
    {text:"两份文件已保存。"},
  ][call_index]!);
  for (const i of [3,4]) {
    assert.deepEqual(llm.calls[i]!.options.tools?.map(t=>t.name),["local_notes.write"]);
    const prompt = llm.calls[i]!.envelope.dynamic_suffix.join("\n");
    assert.match(prompt,/原生的结构化工具调用/);
    assert.doesNotMatch(prompt,/wrong\.md|bad\.md|DSML/);
  }
  assert.ok(result.warnings.includes("WORK_CALL_FORMAT_RETRY"));
  assert.ok(!result.warnings.includes("TOOL_ARGS_INVALID:unstructured"));
  assert.deepEqual(seen.filter(t=>t.tool_name==="local_notes.write").map(t=>t.arguments.rel_path),["one.md","two.md"]);
  assert.doesNotMatch(result.text + streamed,/wrong\.md|bad\.md|DSML/);
  assert.equal(result.text,"两份文件已保存。");
});

test("repeated plain-text tool requests stop without writes, and never override step ceilings", async () => {
  for (const max of [0,3]) {
    const { result, llm, seen, streamed } = await simulate("请根据 brief.md 生成 out.md。", ({call_index}) =>
      !call_index ? {tool_calls:[read("brief.md")]} : {text:"local_notes.write: create out.md"},
      {harnessConfig:{max_agent_steps:max}});
    assert.equal(llm.callCount,max ? 2 : 4);
    assert.deepEqual(seen.map(c=>c.tool_name),["workspace.read_file"]);
    assert.ok(result.warnings.includes("TOOL_ARGS_INVALID:unstructured"));
    assert.ok(result.warnings.includes("NO_WRITE_RECEIPT"));
    assert.doesNotMatch(streamed+result.text,/local_notes\.write/);
  }
});

test("changing a broken patch anchor permits a corrected attempt without relaxing the identical-failure stop", async () => {
  const patch = (target_text: string) => ({ call_id: target_text, tool_name: "local_notes.patch",
    arguments: { workspace_id, rel_path: "calc.ts", target_text, replacement_text: "saved" } });
  const { llm, seen, result } = await simulate("请修改 calc.ts 中的算法。", ({ call_index }) =>
    [{tool_calls:[read("calc.ts")]},{tool_calls:[patch("first")]},{tool_calls:[patch("second")]},
      {tool_calls:[patch("content-calc.ts")]},{text:"已保存，未执行测试。"}][call_index]!, {},
    call => ["first","second"].includes(call.call_id) ? { status:"failed", content: { reason_code:"TARGET_NOT_FOUND" } } : undefined);
  assert.equal(llm.callCount,5);
  assert.deepEqual(seen.map(c => c.call_id), ["read_calc.ts0","first","second","content-calc.ts","verify_write_1"]);
  assert.match(llm.calls[2]!.envelope.dynamic_suffix.join(""), /唯一锚点/);
  assert.ok(!result.warnings.includes("TOOL_FAILED_REPEATED"));
});
