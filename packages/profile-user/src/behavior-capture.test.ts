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
