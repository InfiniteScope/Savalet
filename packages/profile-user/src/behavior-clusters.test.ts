import { test } from "node:test";
import assert from "node:assert/strict";
import { historyWindow } from "./history-window.ts";
import { behaviorGroups, behaviorProposal, behaviorPrompt, corroborated, reviewParaphrase } from "./behavior-clusters.ts";

function windowOf(texts: string[]) {
  return historyWindow(texts.map((text, i) => ({
    session_id: "session-" + i, title: "private title", turns: [{ role: "user" as const, text }],
  })), "deep").rows;
}

const ratings = ["整理候选讲师，按评分从高到低排列。", "把候选书单按评分从高到低排列。", "列出候选餐馆，请按评分从高到低排列。"];
const proposal = { topic: "整理候选", axis: "排序方式", method: "按评分从高到低排列" };
const endpoint = { url: "http://localhost:11434/v1/embeddings", model: "fixture", dimensions: 2 };

test("a semantic review must return direct proof from every chat with all constraints intact", () => {
  const rows = windowOf(ratings);
  const raw = JSON.stringify(proposal);
  const request = reviewParaphrase(raw,rows,rows);
  assert.ok(request);
  assert.doesNotMatch(JSON.stringify(request.prompt),/session-|private title/);
  const match = (quotes: string[]) => request.check(JSON.stringify({quotes}));
  const exact = ratings.map(() => "按评分从高到低排列");
  assert.equal(match(exact)?.draft.observation_count,3);
  assert.equal(match(exact.slice(1)),undefined);
  assert.equal(match([exact[0]!,exact[1]!,"按评分从低到高排列"]),undefined);
  assert.equal(request.check('{"quotes":[],"allow":true}'),undefined);
  assert.equal(request.check('not json'),undefined);
  assert.equal(reviewParaphrase(raw,rows.slice(1),rows),undefined);
  assert.equal(reviewParaphrase(raw,[rows[0]!,rows[0]!,rows[1]!],rows),undefined);
  assert.equal(reviewParaphrase(JSON.stringify({...proposal,method:"按评分从高到低排列，最多10名"}),rows,rows),undefined);
  const temp = windowOf([...ratings.slice(0,2),"整理候选书单，按评分从高到低排列，仅限上月。"]);
  assert.equal(reviewParaphrase(raw,temp,temp),undefined);
});

test("only new evidence seeds complete-link groups, even with a strong bridge between old chats", async t => {
  const rows = windowOf(["Please list A with sources", "Please list B with sources", "Please list C with sources"]);
  const angles = [0, .79, 1.58];
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: angles.map(angle =>
    ({ embedding: [Math.cos(angle), Math.sin(angle)] })) }));
  const groups = await behaviorGroups(rows, new Set([rows[1]!]), endpoint, 2);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.length, 2);
  assert(groups[0]!.includes(rows[1]!));
  assert.deepEqual(await behaviorGroups(rows, new Set(), endpoint, 2), []);
  assert.deepEqual(await behaviorGroups(rows, new Set(rows), endpoint, 0), []);
});

test("only distinct original speakers' instructions count, within a bounded ephemeral window", async t => {
  const rows = windowOf(Array.from({length: 50}, (_, i) => "帮我整理第" + i +
    (i % 2 ? "个文件夹，按照名称排序" : "本相册，按照日期分组")));
  let samples: string[] = [];
  t.mock.method(globalThis, "fetch", async (_: URL, init: RequestInit) => {
    samples = JSON.parse(String(init.body)).input;
    return Response.json({ data: samples.map(s => ({ embedding: s.includes("名称") ? [1,0] : [0,1] })) });
  });
  const groups = await behaviorGroups(rows, new Set(rows), endpoint, 2);
  assert.equal(groups.length, 2);
  assert(groups.every(group => group.length <= 5 && new Set(group.map(r => r.session)).size === group.length));
  assert.equal(new Set(groups.flat()).size, groups.flat().length);
  assert(samples.length <= 32 && samples.length > 0);
  assert(!JSON.stringify([samples, behaviorPrompt(groups[0]!)]).includes("private title"));
  const a = rows[0]!, b = rows[1]!;
  for (const pair of [[a,{...b,session:a.session}], [a,{...b,sample:a.sample}], [a,{...b,qualifier:"例外"}],
    [a,{...b,sample:{...b.sample,prior:"private context"}}]]) {
    assert.deepEqual(await behaviorGroups(pair, new Set(pair), endpoint, 2), []);
  }
});

test("proposals cannot select their witnesses, change order, add a requirement or invent a taste", () => {
  const rows = windowOf(ratings);
  const parse = (p: unknown) => behaviorProposal(JSON.stringify(p), rows, rows, new Set());
  const accepted = parse(proposal);
  assert.equal(accepted?.draft.observation_count, 3);
  assert.deepEqual(Object.values(accepted!.rule.cite), ratings);
  assert.equal(accepted?.proof.length, 3);
  assert.equal(behaviorProposal(JSON.stringify(proposal), rows, rows, new Set(rows.map(r => r.fingerprint))), undefined);
  for (const p of [{...proposal, cite: {}}, {...proposal, method:"按评分从低到高排列"},
    {...proposal,topic:"海底潜水",axis:"永远喜欢地中海饮食"}, {...proposal,topic:"整理候选保险公司"},
    {...proposal,method:"按评分从高到低排列再附上地址"}, {...proposal,method:"总是按评分从高到低排列"}]) {
    assert.equal(parse(p), undefined);
  }
  const searches = windowOf(["帮我找一份葡萄沙拉的食谱。","给我一份黄瓜沙拉食谱。","我需要胡萝卜沙拉的食谱。"]);
  for (const method of ["喜欢沙拉食谱", "找沙拉食谱"]) {
    assert.equal(behaviorProposal(JSON.stringify({ topic: "准备食物", axis: "口味", method }), searches, searches, new Set()), undefined);
  }
  const changed = windowOf([...ratings, "整理候选时，我撤回按评分从高到低排列的要求。"]);
  assert.equal(behaviorProposal(JSON.stringify(proposal), changed.slice(0,3), changed, new Set()), undefined);
  const order = windowOf(["比较两种草莓，先列缺点再列优点。","帮我比较两种工具，先列缺点再列优点。",
    "比较两种背包，先列缺点再列优点。","我希望以后比较时先说优点，最后再谈缺点。"]);
  const first = order.slice(0,3);
  const raw = JSON.stringify({topic:"比较",axis:"比较顺序",method:"先列缺点再列优点"});
  assert(behaviorProposal(raw,first,first,new Set()));
  assert.equal(behaviorProposal(raw,first,order,new Set()),undefined);
  const contrary = windowOf([...first.map(r=>r.sample.user), "我以后比较商品都要先列优点再列缺点。"]);
  assert.equal(behaviorProposal(raw,contrary.slice(0,3),contrary,new Set()),undefined);
});

test("equivalent verbs may share the same grounded object, never a novel qualifier", () => {
  const rows = windowOf(["请归档候选作品，按评分从高到低排列。", "把候选作品分类，按评分从高到低排列。",
    "帮我汇总候选作品，按评分从高到低排列。"]);
  const parse = (topic: string) => behaviorProposal(JSON.stringify({...proposal, topic}),rows,rows,new Set());
  assert.ok(parse("整理候选作品"));
  assert.equal(parse("整理候选摄影作品"),undefined);
  assert.equal(parse("删除候选作品"),undefined);
});

test("a near neighbour cannot displace a group of proven choices or defeat the similarity floor", async t => {
  const rows = windowOf(["介绍线性回归，50字以内", "用两句话讲讲地理大发现", "能否简短解释下隐马尔科夫模型",
    "介绍线性回归的实际应用场景"]);
  let split = false;
  t.mock.method(globalThis, "fetch", async (_: URL, init: RequestInit) => {
    const { input } = JSON.parse(String(init.body)) as { input: string[] };
    return Response.json({ data: input.map(s => ({ embedding: split && s.includes("隐马尔科夫") ? [-1,0] : [1,0] })) });
  });
  const grouped = () => behaviorGroups(rows, new Set(rows), endpoint, 1);
  assert.deepEqual((await grouped())[0],rows.slice(0,3));
  split = true;
  assert(!(await grouped())[0]?.includes(rows[2]!));
});

test("an existing local decision must have three independent witnesses and survive the entire window", () => {
  const turns = ["介绍线性回归，50字以内", "用两句话讲讲地理大发现", "能否简短解释下隐马尔科夫模型"];
  const check = (texts: string[]) => {
    const rows = windowOf(texts);
    return corroborated(rows, rows, new Set());
  };
  const p = check(turns)!;
  assert.equal(p.draft.observation_count, 3);
  assert.match(p.draft.value, /简短/);
  assert.doesNotMatch(p.draft.value, /50|两句/);
  assert.deepEqual(Object.values(p.rule.cite), turns);
  const rows = windowOf([...turns, "以后解释概念不用简短，请详细展开。"]);
  assert.equal(corroborated(rows.slice(0,3),rows,new Set()), undefined);
  assert.equal(check(turns.slice(0,2)), undefined);
  assert.equal(check(["解释 2 句话里的典故", "解释 3 句话里的背景", "解释 1 句话里的隐喻"]), undefined);
  assert.equal(check(["给学员解释热力学，用一句话","给学员解释气压，用两句话","给学员讲解流速，用三句话"]),undefined);
  for (const text of ["讲解风险，至少写两句话", "用两句话总结这份摘要", "我需要详细介绍资产配置",
    "介绍一下帆船的种类", "介绍拍摄手法，限定在3000字以内"]) {
    assert.equal(check([text, ...turns.slice(1)]), undefined);
  }
});

test("a self-contained later request may stand on its own but never sends prior Q&A or unresolved references", async t => {
  const chats = ["帐篷","背包","炉具"].map((name, i) => ({
    session_id: "chat" + i, title: "", turns: [
      {role:"user" as const, text:"之前的天气如何？"},
      {role:"assistant" as const, text:"前两天晴朗。"},
      {role:"user" as const, text:"比较两种" + name + "，先说缺点再列优点。"},
    ],
  }));
  const rows = historyWindow(chats,"deep").rows.filter(r => r.sample.prior);
  assert.equal(rows.length, 3);
  t.mock.method(globalThis, "fetch", async (_: URL, init: RequestInit) => {
    const body = String(init.body);
    assert.doesNotMatch(body, /晴朗|天气/);
    return Response.json({data:JSON.parse(body).input.map(() => ({embedding:[1,0]}))});
  });
  const groups = await behaviorGroups(rows,new Set(rows),endpoint,2);
  assert.equal(groups[0]?.length,3);
  assert.doesNotMatch(JSON.stringify(behaviorPrompt(groups[0]!)), /晴朗|天气/);
  for (const row of rows) row.sample.user = "继续比较上面那个，" + row.sample.user;
  assert.deepEqual(await behaviorGroups(rows,new Set(rows),endpoint,2), []);
});

test("retries, external constraints and unresolved choices are not independent votes", async t => {
  let posts = 0;
  t.mock.method(globalThis, "fetch", () => { posts++; throw Error("unexpected request"); });
  for (const sample of [
    ["程序没有响应，再换一种解决方式。","屏幕又黑了，再换个别的办法。"],
    ["这阵子预算不足，先别打印画册。","版费还没到账，先不发画册。"],
    ["我还没决定采用哪一种排版方式。","要不要换字体还没定下来。"],
  ]) {
    const rows = windowOf(sample);
    assert.deepEqual(await behaviorGroups(rows,new Set(rows),endpoint,2), []);
  }
  assert.equal(posts,0);
});
