import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { reviewHistory, type ReviewMemory } from "./history-review.ts";
import { historyDigest } from "./history-window.ts";
import type { LlmGateway } from "@savalet/llm-gateway";

const day = 86400000;
const start = Date.UTC(2026,1,1);
const choices = ["整理茶叶订单，按交付日期分组。","整理木材订单，按交付日期分组。","整理文具订单，按交付日期分组。"];
const endpoint = { url:"http://localhost:11434/v1/embeddings", model:"demo", dimensions: 2 };
const model: LlmGateway = { async generate() {
  return { text:'{"rules":[]}', usage:{model_calls:1,model_tier:"fast",input_tokens:20,output_tokens:5,cached_tokens:0,latency_ms:1} };
}};
function setup(t: TestContext) {
  const state = { enabled: true, revoke:false, model:"demo", opposite:false };
  t.mock.method(globalThis, "fetch", async (_: URL, init: RequestInit) => {
    const { input } = JSON.parse(String(init.body)) as { input: string[] };
    if (state.revoke) state.enabled = false;
    return Response.json({ data: input.map(() => ({ embedding: state.opposite ? [-1,0] : [1,0] })) });
  });
  const turn = (memory: ReviewMemory | undefined,i: number, text = choices[i]!, chat = "s"+i,
      age = i * 9, mode: "hybrid"|"deep" = "deep") => {
    const now = start+age*day;
    return reviewHistory([{session_id: chat,title:"",turns:[{role:"user",text,created_at:new Date(now).toISOString()}]}],
      {memory,now,model,mode,behaviorEmbedding:()=>state.enabled ? {...endpoint,model:state.model} : null});
  };
  return {state,turn};
}
for (const mode of ["hybrid","deep"] as const) test(mode+" links three isolated windows with no stored wording, no replay",async t=>{
  const {turn}=setup(t);
  let memory:ReviewMemory|undefined;
  for(const i of [0,1,2]){
    const r=await turn(memory,i,undefined,undefined,i*9,mode);
    assert.equal(r.drafts.length,Number(i===2));
    assert.equal(r.memory.behavior?.length,i+1);
    assert.doesNotMatch(JSON.stringify(r.memory),/订单|日期|demo|localhost/);
    memory=JSON.parse(JSON.stringify(r.memory));
    if(i===2) {
      assert.equal(r.drafts[0]?.observation_count,3);
      assert.equal(r.drafts[0]?.label,"整理订单");
      assert.match(r.drafts[0]!.value,/按交付日期分组/);
      const repeat=await turn(memory,i,undefined,undefined,i*9,mode);
      assert.equal(repeat.drafts.length,0);
      assert.equal(repeat.usage.requests,0);
    }
  }
});

test("short predicates require both a stable scope and distinct objects, including across restarts", async t => {
  const { turn } = setup(t);
  const one = await turn(undefined, 0, "写海岛游记，先讲行程再列花费。");
  const two = await turn(one.memory, 1, "写高原游记，先讲行程再列花费。");
  assert.equal(two.drafts.length, 0);
  const stored = JSON.stringify(two.memory);
  assert.doesNotMatch(stored, /海岛|游记|讲行程/);
  for (const text of ["请帮我写高原游记，先讲行程再列花费。", "写篇高原游记，先讲行程再列花费。",
    "写一篇海岛游记，先讲行程再列花费。",
    "写冬季计划，先讲行程再列花费。", "写冬季游记，先列花费再讲行程。",
    "老师要求写冬季游记，先讲行程再列花费。", "本次写冬季游记，先讲行程再列花费。"]) {
    assert.deepEqual((await turn(JSON.parse(stored), 2, text)).drafts, [], text);
  }
  const final = await turn(JSON.parse(stored), 2, "写沙漠游记，先讲行程再列花费。");
  assert.equal(final.drafts.length, 1);
  assert.equal(final.drafts[0]?.value, "写游记时，先讲行程再列花费。");
});

test("courtesy and punctuation changes do not manufacture a third independent assignment", async t => {
  const { turn } = setup(t);
  const a = await turn(undefined, 0);
  const b = await turn(a.memory, 1);
  const repeat = await turn(b.memory, 2, "麻烦你整理茶叶订单，按交付日期分组！");
  assert.equal(repeat.memory.behavior?.length, 2);
  assert.deepEqual(repeat.drafts, []);
  const previous = historyDigest(JSON.stringify(["choice-v5",endpoint.model,endpoint.url,endpoint.dimensions]));
  const old = {...b.memory,behavior:b.memory.behavior?.map(v => ({...v,model:previous,objectDigest:undefined}))};
  const migrated = await turn(old,2,"请帮我整理茶叶订单，按交付日期分组。");
  assert.deepEqual(migrated.drafts, []);
  assert.equal(migrated.memory.behavior?.length, 1);
  assert.ok(b.memory.seen.every(id => migrated.memory.seen.includes(id)));
});

test("position changes preserve the task, its field and the independence of three decisions",async t=>{
  const {turn}=setup(t);
  const first = await turn(undefined,0,"按交付日期进行分组。请帮我整理园艺订单。");
  const second = await turn(first.memory,1,"整理生鲜订单，按交付日期进行分组，方便我核查进度。");
  assert.deepEqual([...first.drafts,...second.drafts],[]);
  for (const change of [
    "整理园艺订单，按交付日期进行分组。",
    "按交付日期进行分组；请整理百元以上的订单。",
    "按发货日期进行分组，整理器材订单。",
    "按交付日期进行分组，整理器材订单，方便我只看最近一周的情况。",
    "按交付日期进行分组，再整理器材订单。",
  ]) assert.deepEqual((await turn(second.memory,2,change)).drafts,[],change);
  const third = await turn(second.memory,2,"谢谢；整理器材订单，按交付日期进行分组。");
  assert.deepEqual(third.drafts.map(d=>d.value),["整理订单时，按交付日期进行分组。"]);
  const a = await turn(undefined,0,"Group by expected arrival date. Organize spring deliveries.");
  const b = await turn(a.memory,1,"Organize fall deliveries, group by expected arrival date, so that I can check progress.");
  for (const field of ["expected departure date","expected arrival time"]) {
    assert.deepEqual((await turn(b.memory,2,"Organize summer deliveries, group by "+field+".")).drafts,[]);
  }
  const c = await turn(b.memory,2,"Organize summer deliveries, group by expected arrival date.");
  assert.deepEqual(c.drafts.map(d=>d.value),["When asked to organize delivery, group by expected arrival date."]);
});

test("three related requests with different action words preserve the order and common task, not the source material", async t => {
  const { turn } = setup(t);
  const first = await turn(undefined, 0, "起草木工简报，首先写进展，然后列问题。");
  const second = await turn(first.memory, 1, "请帮我写制衣简报，先写进展再列问题。");
  assert.deepEqual([...first.drafts, ...second.drafts], []);
  const copy = JSON.stringify(second.memory);
  assert.doesNotMatch(copy, /简报|进展|问题|制衣|起草|木工/);
  for (const other of ["撰写制衣简报，先写进展再列问题。","撰写木工简报，先写进展再列问题。",
      "撰写旅行游记，先写进展再列问题。","撰写木雕简报，先列问题再写进展。",
      "撰写木雕简报，先写进展再列三个问题。","撰写木雕简报，先写进展再列问题，附上报价。",
      "撰写木雕简报，先写进展再列问题，仅限本轮。","撰写木雕简报，先写进展再列问题，客户要求的。"]) {
    assert.deepEqual((await turn(JSON.parse(copy), 2, other)).drafts, [], other);
  }
  const third = await turn(JSON.parse(copy), 2, "撰写陶艺简报，先写进展再列问题。");
  assert.deepEqual(third.drafts.map(d => [d.label,d.value,d.observation_count]),
    [["撰写简报","撰写简报时，先写进展再列问题。",3]]);
  const changed = await turn(JSON.parse(copy), 2, "撰写制鞋简报，先列问题再写进展。");
  assert.deepEqual((await turn(changed.memory, 3, "起草陶艺简报，先写进展再列问题。")).drafts, []);
});

test("a portable operation can change the type of material but not method, direction, or operation", async t => {
  const { turn } = setup(t);
  const first = await turn(undefined, 0, "比较金属支架，先算成本再看寿命。");
  const second = await turn(first.memory, 1, "对比新型轮胎，先算成本再看寿命。");
  for (const text of ["出售新款手表，先算成本再看寿命。","比较新型轮胎，先算成本再看寿命。",
      "设计新款手表，先算成本再看寿命。","对照电动工具，先看寿命再算成本。"]) {
    assert.deepEqual((await turn(second.memory, 2, text)).drafts, [], text);
  }
  const final = await turn(second.memory, 2, "比较电动工具，先算成本再看寿命。");
  assert.equal(final.drafts[0]?.value,"比较时，先算成本再看寿命。");
  assert.equal(final.drafts[0]?.label,"比较 · 步骤顺序");
  assert.match(final.drafts[0]!.excerpt!, /不同材料/);
});

test("semantic witnesses cannot count a repeated object under a different verb", async t => {
  const { turn } = setup(t);
  const one = await turn(undefined, 0, "请设计秋季活动单，单独列出交通费用。");
  const two = await turn(one.memory, 1, "帮我编制冬季活动单，附上单独的交通费用。");
  assert.deepEqual((await turn(two.memory, 2, "制作秋季活动单，分别列明交通费用。")).drafts, []);
});

test("one scan and incremental scans agree on recipients, changed arguments, and an evidenced sequence", async t => {
  const { turn } = setup(t);
  const run = (texts: string[]) => reviewHistory(texts.map((text, i) => ({
    session_id:"chat-" + i, title:"", turns:[{role:"user" as const, text, created_at:new Date(start+i*day).toISOString()}],
  })),{ now:start+4*day, mode:"deep", model, behaviorEmbedding:()=>endpoint });
  const routine = ["起草木工简报，首先写进展，然后列问题。","请帮我写制衣简报，先写进展再列问题。","撰写陶艺简报，先写进展再列问题。"];
  const first = await run(routine);
  assert.equal(first.usage.requests, 1);
  assert.deepEqual(first.drafts.map(d=>d.value), ["撰写简报时，先写进展再列问题。"]);
  for (const rows of [
    ["整理航线名单，按覆盖人数排序。","整理投放建议，按覆盖人数排序。","整理活动时间，按覆盖人数排序。"],
    ["整理木工档案，保留地点和交通费用。","整理制衣记录，保留地点和交通费用。","整理春季简报，保留地点和交通费用。"],
    ["写给同学的通知，先说地点再列费用。","写给老师的通知，先说地点再列费用。","写给家长的通知，先说地点再列费用。"],
    ["Draft a note for parents, keep the departure time.","Write a note for guests, keep the departure time.",
      "Compose a note for teachers, keep the departure time."],
    ["写初春的通知，保留地点和交通费用。","撰写残冬的通知，保留地点和交通费用。","撰写年后的通知，保留地点和交通方法。"],
    ["Draft a summer bulletin, keep the departure time.","Write a fall bulletin, keep the departure time.",
      "Compose a spring bulletin, keep the departure date."],
    ["起草木工简报，首先写进展，然后列问题。","撰写制衣简报，先写进展再列问题。","写陶艺简报，先列问题再写进展。"],
    ["起草木工简报，首先写进展，然后列问题。","撰写制衣简报，先写进展再列问题。","写木工简报，先写进展再列问题。"],
  ]) {
    assert.deepEqual((await run(rows)).drafts, [], rows.join(" "));
    const one = await turn(undefined, 0, rows[0]);
    const two = await turn(one.memory, 1, rows[1]);
    const three = await turn(two.memory, 2, rows[2]);
    assert.deepEqual([...one.drafts,...two.drafts,...three.drafts], [], rows.join(" "));
  }
});

test("an unrelated subject cannot dilute a precise pattern and distant opposite evidence still invalidates it", async t => {
  const { turn, state } = setup(t);
  const one = await turn(undefined, 0, choices[0], undefined, 0);
  const two = await turn(one.memory, 1, choices[1], undefined, 1);
  const other = await turn(two.memory, 2, "整理培训资料，按交付日期分组。", undefined, 2);
  assert.deepEqual(other.drafts, []);
  const named = await turn(other.memory, 3, choices[2], undefined, 3);
  assert.equal(named.drafts[0]?.label, "整理订单");
  assert.equal(named.drafts[0]?.observation_count, 3);
  state.opposite = true;
  const correction = await turn(two.memory, 2, "整理电器订单，不要按交付日期分组。", undefined, 2);
  state.opposite = false;
  assert.deepEqual((await turn(correction.memory, 3, choices[2], undefined, 3)).drafts, []);
});

test("distinct wording requires a shared method, not just high topic similarity", async t => {
  const { turn } = setup(t);
  const one = await turn(undefined, 0, "请设计秋季活动单，单独列出交通费用。");
  const two = await turn(one.memory, 1, "帮我编制冬季活动单，附上单独的交通费用。");
  const three = await turn(two.memory, 2, "制作春季活动单，分别列明交通费用。");
  assert.equal(one.drafts.length + two.drafts.length, 0);
  assert.equal(three.drafts[0]?.observation_count, 3);
  assert.match(three.drafts[0]!.value, /交通费用/);
  assert.doesNotMatch(JSON.stringify(three.memory), /活动单|交通|费用/);
  for (const other of ["制作春季活动单，单独列出住宿说明。","制作春季活动单，不要列出交通费用。",
    "制作春季活动单，分别列明住宿费用。", "制作春季活动单，先列明交通费用再列住宿费用。",
    "制作春季活动单，分别列明两项交通费用。", "制作春季活动单，客户要求分别列明交通费用。"]) {
    const r = await turn(two.memory, 2, other);
    assert.equal(r.drafts.length, 0, other);
  }
});

test("dated backfills corroborate an unchanged decision in any order, without reviving superseded choices", async t => {
  setup(t);
  const now = start + 6 * day;
  const observe = (memory: ReviewMemory | undefined, index: number, text = choices[index]!) =>
    reviewHistory([{ session_id: "backfill-" + index, title: "", turns: [
      { role: "user", text, created_at: new Date(start + index * day).toISOString() },
    ] }], { mode: "hybrid", model, now, memory, behaviorEmbedding: () => endpoint });
  for (const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
    let memory: ReviewMemory | undefined;
    for (const [i, id] of order.entries()) {
      const result = await observe(memory, id);
      assert.equal(result.drafts.length, Number(i === 2), String(order));
      if (i === 2) {
        assert.equal(result.drafts[0]?.observation_count, 3);
        assert.equal(result.drafts[0]?.label, "整理订单");
        assert.deepEqual((await observe(result.memory, id)).drafts, []);
      }
      memory = structuredClone(result.memory);
    }
  }
  let memory = (await observe(undefined, 3, "整理园艺订单，按成本排序。")).memory;
  for (const id of [2,0,1]) {
    const result = await observe(memory, id);
    assert.deepEqual(result.drafts, []);
    memory = result.memory;
  }
});

test("a first scan separates multiple independent routines even with a crowded vector neighbourhood", async t => {
  setup(t);
  const now = start + 24 * day;
  const sessions = [
    ...choices,
    ...["台北", "杭州", "上海"].map(city => "整理" + city + "照片，按拍摄时间排序。"),
    ...["乡村", "海岛", "公路"].map(subject => "翻译" + subject + "游记，保留原文地名。"),
    ...["校园", "公司", "协会"].map(subject => "分析" + subject + "问卷，按年龄分组。"),
  ].map((text, i) => ({
    title: "", session_id: "session-" + i,
    turns: [{ role: "user" as const, text, created_at: new Date(now - i * 1000).toISOString() }],
  }));
  const run = (rows: typeof sessions, memory?: ReviewMemory) => reviewHistory(rows, {
    mode: "deep", now, memory, model, behaviorEmbedding: () => endpoint,
  });
  const result = await run(sessions);
  assert.deepEqual(result.drafts.map(d => d.label).sort(), ["整理订单", "整理照片", "翻译游记", "分析问卷"].sort());
  assert.ok(result.drafts.every(d => d.observation_count === 3));
  assert.equal(result.usage.requests, 1);
  assert.deepEqual((await run(sessions, result.memory)).drafts, []);
  const mixed = sessions.slice(0,3).concat([{ title: "", session_id: "reversal", turns: [
    { role: "user", text: "整理其他订单，按成本排序。", created_at: new Date(now).toISOString() },
  ] }]);
  assert.deepEqual((await run(mixed)).drafts, []);
});

test("opposite edits with identical object words and equal vectors do not form a majority", async t => {
  const { turn } = setup(t);
  const a = await turn(undefined, 0, "整理春季工作简报，保留项目名称和进度说明。");
  const b = await turn(a.memory, 1, "整理秋季工作简报，保留项目名称和进度说明。");
  assert.equal(b.memory.behavior?.length, 2);
  for (const edit of ["去掉", "省略", "保留日期，去掉"]) {
    const c = await turn(b.memory, 2, "整理冬季工作简报，" + edit + "项目名称和进度说明。");
    assert.equal(c.drafts.length, 0);
  }
});

test("interleaved projects keep separate recurring procedures and a later conflict stays in scope", async t => {
  const { turn } = setup(t);
  const photos = ["春季", "夏季", "冬季"].map(s => "整理" + s + "照片，按拍摄时间排序。");
  let memory: ReviewMemory | undefined;
  const results: string[] = [];
  for (const [i, text] of choices.flatMap((choice, n) => [choice, photos[n]!]).entries()) {
    const result = await turn(memory, i, text, undefined, i);
    for (const draft of result.drafts) results.push(draft.value);
    memory = result.memory;
  }
  assert.deepEqual(results, ["整理订单时，按交付日期分组。", "整理照片时，按拍摄时间排序。"]);
  const correction = await turn(memory, 6, "整理体育照片，按文件名排序。", undefined, 6);
  assert.deepEqual(correction.drafts, []);
  const after = await turn(correction.memory, 7, "整理纪实照片，按拍摄时间排序。", undefined, 7);
  assert.deepEqual(after.drafts, []);
  assert.equal(after.memory.behavior?.length, 4);
});

test("same chat, retries, expiry, veto, change, incompatible model or withdrawal cannot complete a pattern",async t=>{
  const {turn,state}=setup(t);
  const first=await turn(undefined,0);
  const base=(await turn(first.memory,1)).memory;
  const saved=JSON.stringify(base);
  for(const r of [
    await turn(base,2,undefined,"s1"),await turn(base,2,choices[0]),await turn(base,2,undefined,undefined,32),
    await turn(base,2,"整理快递订单，按成本排序。"),
    await turn(base,2,"整理展会订单，按交付日期分组，仅限本周。"),
    await turn(base,2,"公司规定整理订单必须按交付日期分组。"),
  ]) assert.equal(r.drafts.length,0);
  const contrary=await turn(base,2,"我撤回之前整理订单时按交付日期分组的要求。");
  assert.equal((await turn(contrary.memory,3,choices[2])).drafts.length,0);
  const different=await turn(base,2,"整理快递订单，按成本排序。");
  assert.equal((await turn(different.memory,3,choices[2])).drafts.length,0);
  const unknownAge=await reviewHistory([{session_id:"later",updated_at:new Date(start+19*day).toISOString(),
    title:"",turns:[{role:"user",text:choices[2]!}]}],
    {memory:base,now:start+19*day,model,mode:"deep",behaviorEmbedding:()=>endpoint});
  assert.equal(unknownAge.drafts.length,0);
  state.model="other";
  assert.equal((await turn(base,2)).drafts.length,0);
  state.model="demo"; state.opposite=true;
  assert.equal((await turn(base,2)).drafts.length,0);
  state.opposite=false;state.revoke=true;
  const latest=await turn(base,2);
  assert.equal(latest.drafts.length,0);
  assert.equal(latest.memory.behavior?.length??0,0);
  assert.equal(JSON.stringify(base),saved);
});
