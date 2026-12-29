import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { LlmGateway } from "@savalet/llm-gateway";
import { reviewHistory, type ReviewOptions, type ReviewMemory } from "./history-review.ts";
import { historyDigest } from "./history-window.ts";

const start = Date.UTC(2026, 1, 1);
const day = 86400000;
const stamp = (i: number) => start+i*8*day;
const endpoint = { url: "http://localhost:11434/v1/embeddings", model: "fixture", dimensions: 256 };
function fixture(t: TestContext) {
  const order: string[] = [];
  const state = {
    before: () => {}, during: () => {}, modelResult: '{"rules":[]}', fail:false, collapsed:false,
    enabled:true, allowed:true, rotate:false, broken:false,
  };
  const inputs:string[][] = [], prompts:string[] = [];
  t.mock.method(globalThis, "fetch", async (_: URL, init: RequestInit) => {
    const { input } = JSON.parse(String(init.body)) as { input:string[] };
    order.push("vector");
    inputs.push(input);
    state.before();
    if (state.fail) throw Error("offline");
    return Response.json({ data:input.map((_,i) => ({
      index:i, embedding:Array.from({length:256}, (_,j) => state.collapsed ? 1 :
        (j % 2 === i%2 ? 1 : -1) * (j < inputs.length*4 + i ? -1 : 1)),
    })) });
  });
  const model: LlmGateway = { async generate(input) {
    order.push("model");
    prompts.push(input.dynamic_suffix.join(" "));
    state.during();
    return { text:state.broken ? "malformed" : state.modelResult,
      usage:{model_calls:1,model_tier:"fast",input_tokens:10,output_tokens:3,cached_tokens:0,latency_ms:3} };
  }};
  function turn(i: number, text:string, memory?:ReviewMemory, options:Partial<ReviewOptions>={}) {
    const now=stamp(i);
    return reviewHistory([{session_id:"chat"+i,title:"",turns:[{role:"user",text,created_at:new Date(now).toISOString()}]}],
      { memory:memory && structuredClone(memory),now,mode:"deep", maxBatches:1,model,
        behaviorEmbedding:()=>state.enabled ? {...endpoint, model:state.rotate ? "different":endpoint.model} : null,
        authorized:()=>state.allowed,...options });
  }
  return {order,inputs,prompts,state,turn,model};
}

test("an accepted declaration still leaves its independent dated witness before the only generation slot",async t=>{
  const {turn,state,order}=fixture(t);
  const text="我整理采购订单时，通常按交付日期分组。";
  state.modelResult=JSON.stringify({rules:[{kind:"habit",topic:"整理采购订单",axis:"分组方式",value:text,cite:{m1:text}}]});
  const r=await turn(0,text);
  assert.deepEqual(order,["vector","model"]);
  assert.equal(r.drafts.length,1);
  assert.equal(r.memory.behavior?.length,1);
  assert.doesNotMatch(JSON.stringify(r.memory),/采购订单|交付日期|localhost/);
  const again=await turn(0,text,r.memory);
  assert.deepEqual(again.drafts,[]);
  assert.deepEqual(order,["vector","model"]);
});

for (const mode of ["deep","hybrid"] as const) test(mode+" extracts a full procedure across unnamed activities and noisy boundaries",async t=>{
  const {turn,inputs,state}=fixture(t);
  const a = await turn(0,"制定展览计划，先列已知条件再给出操作步骤。",undefined,{mode});
  const b = await turn(1,"场地布置请先列已知条件再给出操作步骤。",a.memory,{mode});
  assert.equal(a.drafts.length + b.drafts.length,0);
  assert.doesNotMatch(JSON.stringify(b.memory),/展览|场地|已知条件|步骤/);
  const text = "复盘巡演事故首先列已知条件，然后给出操作步骤。";
  const c = await turn(2,text,b.memory,{mode});
  assert.deepEqual(inputs.at(-1),[text,"首先列已知条件，然后给出操作步骤"]);
  assert.deepEqual(c.drafts.map(d => [d.label,d.value,d.observation_count]),
    [["复盘巡演事故","复盘巡演事故，首先列已知条件，然后给出操作步骤。",3]]);
  assert.match(c.drafts[0]!.excerpt!,/适用范围/);
  for (const change of [
    "复盘巡演事故先列操作步骤再给出已知条件。",
    "复盘巡演事故先列未知条件再给出操作步骤。",
    "复盘巡演事故先列已知条件再给出操作步骤和审批人。",
    "场地布置，先列已知条件再给出操作步骤。",
    "仅对特别活动复盘巡演事故先列已知条件再给出操作步骤。",
    "复盘巡演事故，先列已知条件再给出操作步骤，只限客户。",
    "复盘巡演事故听说要先列已知条件再给出操作步骤，是真的吗？",
  ]) assert.deepEqual((await turn(2,change,b.memory,{mode})).drafts,[],change);
  state.collapsed=true;
  const ca = await turn(0,"制定展览计划，先列已知条件再给出操作步骤。",undefined,{mode});
  const cb = await turn(1,"场地布置请先列已知条件再给出操作步骤。",ca.memory,{mode});
  assert.deepEqual((await turn(2,text,cb.memory,{mode})).drafts,[]);
});

test("a near-identical choice changing a numeric relation or its operands cannot act as a third witness", async t=>{
  const {turn}=fixture(t);
  const a = await turn(0,"核对手工预算，单独列出金额至少50元的项目。");
  const b = await turn(1,"编写巡演开销，单独列出金额至少50元的项目。",a.memory);
  const third = (rule: string) => turn(2,"场地清单，单独列出金额"+rule+"的项目。",b.memory);
  assert.equal((await third("至少50元")).drafts.length,1);
  for (const rule of ["至少51元","至少50美元","最多50元","恰好50元","高于50元","上限为50元","不足50元","不超过50元","超过50元但少于100元"]) {
    assert.deepEqual((await third(rule)).drafts,[],rule);
  }
});

test("locative and temporal choices preserve scope without confusing co-occurrence with quantity", async t=>{
  const {turn}=fixture(t);
  const a = await turn(0,"试读随笔，观点后标原出处和页码。");
  const b = await turn(1,"活动纪要里每一条判断旁写出原始出处与页码。",a.memory);
  const c = await turn(2,"文献对照时让判断能追溯到原文，一并给出页码。",b.memory);
  assert.equal(c.drafts[0]?.observation_count,3);
  assert.equal(c.drafts[0]?.label,"文献对照");
  for (const other of ["文献对照时让判断能追溯到原文并给出一个页码。","文献对照时让判断能追溯到原文但不要附页码。",
    "文献对照时让判断能追溯到原文并只给出页码。","文献对照时让判断能追溯到原文并给出第一页页码。"]) {
    assert.deepEqual((await turn(2,other,b.memory)).drafts,[],other);
  }
});

test("shared boilerplate cannot hide a substituted field, even with two near-constant vector views", async t=>{
  const {turn}=fixture(t);
  const a = await turn(0,"核对预约清单，单独列出登记时的开始日期。");
  const b = await turn(1,"编写工作安排，单独列出登记时的开始日期。",a.memory);
  for (const other of ["夏季计划，单独列出登记时的结束日期。","夏季计划，单独列出登记时的开始地点。",
    "夏季计划，单独列出登记时的开始日期和地点。","整理百人以上的行程，单独列出登记时的开始日期。"]) {
    assert.deepEqual((await turn(2,other,b.memory)).drafts,[],other);
  }
  assert.equal((await turn(2,"夏季计划，单独列出登记时的开始日期。",b.memory)).drafts.length,1);
});

test("a bounded procedural clause may precede, follow or sit between the task and a reason", async t=>{
  const {turn,inputs}=fixture(t);
  const method = "把引用依据写在每个观点后面";
  const a = await turn(0,method+"，审阅营销简报。");
  const b = await turn(1,"核对活动安排；"+method+"，便于后续校对。",a.memory);
  const c = await turn(2,"整理产品说明，"+method+"。",b.memory);
  assert.deepEqual(inputs.map(pair=>pair[1]),[method,method,method]);
  assert.deepEqual(c.drafts.map(d=>[d.label,d.value,d.observation_count]),
    [["整理产品说明","整理产品说明，"+method+"。",3]]);
  assert.doesNotMatch(JSON.stringify(c.memory),/引用依据|校对|简报|观点/);
  for (const other of [
    method+"，审阅营销简报，谢谢。", // retry, different wording
    method+"，整理产品说明，另写一份邀请函。",
    method+"，整理产品说明，仅对超过标准的部分。",
    method+"，整理产品说明，只标三处。",
    method+"，整理产品说明，客户要求这样安排。",
    method+"，整理产品说明，再按创建日期进行分组。",
    method+"，整理产品说明，方便我先隐藏部分内容。",
    "把报价金额写在每个观点后面，整理产品说明。",
    "把每个观点写在引用依据后面，整理产品说明。",
    "把引用依据写在每个观点前面，整理产品说明。",
    "别"+method+"，整理产品说明。",
    method+"，谢谢。", // missing the task
  ]) assert.deepEqual((await turn(2,other,b.memory)).drafts,[],other);
});

test("semantic agreement between personal accounts can precede lexical agreement across weeks",async t=>{
  const {turn,order}=fixture(t);
  const a=await turn(0,"我去市区看展，先把公交路线存成离线地图。");
  const b=await turn(1,"我到外地出差，先把沿途地图离线保存。",a.memory);
  const c=await turn(2,"野外徒步前，我会先下载离线地图。",b.memory);
  assert.equal(a.drafts.length+b.drafts.length,0);
  assert.deepEqual(order,Array.from({length:3},()=>["vector","model"]).flat());
  assert.equal(c.drafts[0]?.observation_count,3);
  assert.doesNotMatch(JSON.stringify(c.memory),/地图|离线|出差/);
  for(const text of ["野外徒步前，我会删除离线地图。","旅行之前，我被迫下载离线地图。","野外徒步前，我不下载离线地图。"]) {
    assert.equal((await turn(2,text,b.memory)).drafts.length,0);
  }
});

test("local-only observations do not expand hybrid generation input or advance a model cursor", async t=>{
  const {turn,prompts,order,model}=fixture(t);
  const text="制作春季活动单，分别列明交通费用。";
  const r=await turn(0,text,undefined,{mode:"hybrid"});
  assert.deepEqual(order,["vector"]);
  assert.equal(r.memory.behavior?.length,1);
  assert.equal(r.memory.seen.length,0);
  await turn(0,text,r.memory,{mode:"hybrid"});
  assert.deepEqual(order,["vector"]);
  assert.deepEqual(prompts,[]);
  const mixed=await reviewHistory(["以后用英文回答。",text].map((value,i)=>({
    session_id:"independent"+i,title:"",turns:[{role:"user" as const,text:value,created_at:new Date(start).toISOString()}],
  })),{mode:"hybrid",now:start,model,behaviorEmbedding:()=>endpoint});
  assert.equal(mixed.memory.behavior?.length,1);
  assert.equal(mixed.drafts.length,1);
  assert.equal(mixed.usage.requests,0);
});

test("a sentence with no standalone scope can support two later choices, never name the habit", async t=>{
  const {turn,order}=fixture(t);
  const first=await turn(0,"I store spare keys in waterproof envelopes.");
  assert.equal(first.memory.behavior?.[0]?.supportOnly,true);
  assert.deepEqual(order,["vector","model"]);
  const next=await turn(1,"For the boat trip, I keep keys in waterproof envelopes.",first.memory);
  const last=await turn(2,"For the river crossing, I put keys in waterproof envelopes.",next.memory);
  assert.equal(last.drafts[0]?.observation_count,3);
  const weak=await turn(1,"I carry keys in waterproof envelopes.",first.memory);
  const only=await turn(2,"I transport keys in waterproof envelopes.",weak.memory);
  assert.equal(only.drafts.length,0);
  assert.doesNotMatch(JSON.stringify(only.memory),/keys|envelope/);
});

test("a local omission repair cannot resurrect an earlier choice in a changing thread",async t=>{
  const {model}=fixture(t);
  const old="我整理采购订单时，通常按交付日期分组。";
  const turns=[old,"现在按采购来源分类。"].map(text=>({role:"user" as const,text}));
  const r=await reviewHistory([{session_id:"one",title:"",turns}],{mode:"deep",model,behaviorEmbedding:()=>endpoint});
  assert.ok(r.drafts.every(d=>!d.value.includes("交付日期")));
});

test("an unsegmented task object cannot act as a supporting method",async t=>{
  const {turn,order}=fixture(t);
  for (const topic of ["整理山脉和气候的研究报告。","能帮我整理图书目录吗。","Describe the history of the postal service."]) {
    const r=await turn(0,topic);
    assert.deepEqual(r.memory.behavior,[]);
  }
  assert.deepEqual(order,["model","model","model"]);
});

test("the grouping field is decisive even with high dual similarity",async t=>{
  const {turn}=fixture(t);
  const a=await turn(0,"汇总工作申请，按创建时间分组。");
  const b=await turn(1,"汇总处理记录，按开始时间分组。",a.memory);
  const c=await turn(2,"汇总客户工单，按结束时间分组。",b.memory);
  assert.equal(c.drafts.length,0);
});

test("a directly stated first-person routine does not require repetition even when omitted by the model",async t=>{
  const {turn}=fixture(t);
  const direct=await turn(0,"我整理采购订单时，通常按交付日期分组。");
  assert.equal(direct.drafts.length,1);
  assert.match(direct.drafts[0]!.value,/交付日期/);
  assert.equal(direct.drafts[0]!.observation_count,1);
  for (const message of ["我同事整理采购订单时，通常按交付日期分组。","我这次整理订单时，先按交付日期分组。",
    "我被迫按交付日期分组。","请把我常用的分组方式换一下。"]) {
    assert.equal((await turn(0,message)).drafts.length,0);
  }
});

test("neither vector caching nor a local declaration can override refusal, isolation or zero budget", async t=>{
  const {turn,order}=fixture(t);
  const text="我整理采购订单时，通常按交付日期分组。";
  const denied=await turn(0,text+"别记住这段对话。");
  assert.equal(denied.drafts.length,0);
  assert.deepEqual(order,[]);
  await turn(0,text,undefined,{maxBatches:0});
  assert.deepEqual(order,[]);
  const local=await turn(0,text,undefined,{mode:"local"});
  assert.deepEqual(order,[]);
  assert.equal(local.memory.behavior,undefined);
});

test("a self-contained later request can vote without borrowing assistant words or a previous object",async t=>{
  const {model,inputs}=fixture(t);
  const sessions=[{session_id:"s",title:"",turns:[
    {role:"user" as const,text:"讲讲怎么走到山顶。"},
    {role:"assistant" as const,text:"从北门进，沿小路直走。"},
    {role:"user" as const,text:"整理旅行开支明细，按付款日期分组。",created_at:new Date(start).toISOString()},
  ]}];
  const run=()=>reviewHistory(sessions,{mode:"deep",model,now:start,behaviorEmbedding:()=>endpoint});
  assert.equal((await run()).memory.behavior?.length,1);
  assert.match(JSON.stringify(inputs),/付款日期/);
  assert.doesNotMatch(JSON.stringify(inputs),/北门|山顶/);
  sessions[0]!.turns[2]!.text="整理上面这些，按付款日期分组。";
  assert.equal((await run()).memory.behavior?.length,0);
});

test("a later broken batch cannot discard reviewed observations or persist pending ones",async t=>{
  const {model,inputs,state}=fixture(t);
  let calls=0;
  state.during=()=>{ if(++calls>1) state.broken=true; };
  const sessions=Array.from({length:25},(_,i)=>({session_id:"s"+i,title:"",
    turns:[{role:"user" as const,text:"整理客户第"+i+"组凭证，按录入日期分组。",created_at:new Date(start+i).toISOString()}]}));
  const result=await reviewHistory(sessions,{mode:"deep",model,now:start+day,behaviorEmbedding:()=>endpoint});
  assert.equal(result.error,"invalid");
  assert.equal(result.usage.requests,2);
  assert.equal(inputs.length,1);
  const votes=result.memory.behavior!;
  assert.ok(votes.length>0);
  assert.equal(result.memory.seen.length,result.usage.analyzed);
  const reviewed=new Set(sessions.slice(0,result.usage.analyzed).map(s=>historyDigest(s.session_id)));
  assert.ok(votes.every(v=>reviewed.has(v.chat)));
});

test("aborted or failed reviews never commit a speculative vote or charge twice", async t=>{
  const {turn,order,state}=fixture(t);
  const text="整理茶叶订单，按交付日期分组。";
  state.broken=true;
  const failed=await turn(0,text);
  assert.equal(failed.error,"invalid");
  assert.equal(failed.memory.behavior?.length,0);
  assert.equal(failed.memory.seen.length,0);
  state.broken=false;
  state.during=()=>{state.rotate=true;};
  const switched=await turn(0,text,failed.memory);
  assert.equal(switched.memory.behavior,undefined);
  state.rotate=false;
  state.during=()=>{};
  state.before=()=>{ state.allowed=false; };
  const denied=await turn(0,text);
  assert.equal(denied.memory.behavior?.length??0,0);
  assert.equal(denied.usage.requests,0);
  assert.deepEqual(order,["vector","model","vector","model","vector"]);
});

test("an unavailable vector service leaves ordinary declarations and the generation budget intact",async t=>{
  const {turn,state,order}=fixture(t);
  state.fail=true;
  const text="我整理入库单时，通常按到货时间分组。";
  state.modelResult=JSON.stringify({rules:[{kind:"habit",topic:"整理入库单",axis:"分组方式",value:text,cite:{m1:text}}]});
  const r=await turn(0,text);
  assert.equal(r.drafts.length,1);
  assert.deepEqual(order,["vector","model"]);
  assert.equal(r.memory.behavior?.length,0);
  assert.equal(r.usage.requests,1);
  assert.equal(r.memory.pendingBehavior?.length,1);
  state.fail=false;
  const retry=await turn(0,text,r.memory);
  assert.deepEqual(order,["vector","model","vector"]);
  assert.deepEqual(retry.memory.seen,r.memory.seen);
  assert.equal(retry.memory.pendingBehavior,undefined);
  assert.equal(retry.memory.behavior?.length,1);
  assert.deepEqual(retry.drafts,[]);
  await turn(0,text,retry.memory);
  state.rotate=true;
  await turn(0,text,r.memory);
  assert.deepEqual(order,["vector","model","vector"]);
});

test("three local-only witnesses never need a spare model call to corroborate each other",async t=>{
  const {order,model}=fixture(t);
  const sessions=["制作春季活动单，分别列明交通费用。","设计秋季安排表，单独标上路费预算。","列出出行计划，标记车票开销。"]
    .map((text,i)=>({session_id:"different"+i,title:"",turns:[{role:"user" as const,text,created_at:new Date(start+i).toISOString()}]}));
  const r=await reviewHistory(sessions,{now:start+day,mode:"hybrid",maxBatches:1,model,behaviorEmbedding:()=>endpoint});
  assert.deepEqual(order,["vector"]);
  assert.equal(r.memory.behavior?.length,3);
  assert.equal(r.drafts[0]?.observation_count,3);
  assert.doesNotMatch(JSON.stringify(r.memory),/交通|路费|车票/);
  const full=await reviewHistory(sessions,{now:start+day,mode:"deep",maxBatches:1,model,behaviorEmbedding:()=>endpoint});
  assert.deepEqual(order,["vector","vector","model"]);
  assert.equal(full.drafts[0]?.observation_count,3);
});
