import assert from "node:assert/strict";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { analyzeConversationHistoryProgrammatically as replay, createUserProfileService, externalHistorySuggestions as local,
  historyWindow, reviewHistory, type ConversationProfileSource } from "./index.ts";

const context: RequestContext = {
  request_id: "r", session_id: "s", message: "synthetic", received_at: "2026-01-01T01:00:00Z",
  location: { kind: "local", workspace_id: "" },
  viewer: { role: "owner", user_id: "u", visible_scopes: ["blog-public", "ws:test"] },
};
function service(llm?: MockLlmGateway) {
  let snapshot: unknown = null;
  let version = 0;
  return createUserProfileService({ llm, core: {
    async read<T>() { return { value: structuredClone(snapshot) as T | null, revision: version ? String(version) : null }; },
    async save(_key, _revision, data) { snapshot = structuredClone(data); return { revision: String(++version) }; },
  } });
}
function chat(text: string, id = "synthetic-history"): ConversationProfileSource {
  return { session_id: id, title: "private title", turns: [{ role: "user", text }] };
}
const claim = { kind: "explicit", topic: "排练乐曲", axis: "准备顺序", ids: ["m1"],
  choice: "先读谱，再热身", quote: "先读谱，再热身" };
function response(...items: unknown[]) {
  return new MockLlmGateway({ replies: [{ text: JSON.stringify({ items }) }] });
}

test("independent activities and separate dimensions remain independently reviewable in chat, history and local imports", async () => {
  const text = "我写邮件时喜欢开门见山；我校对小说时习惯先查人物关系。";
  const fields = "我做播客时，音乐偏爱爵士乐，话筒常用动圈麦。";
  for (const [message, expected] of [[text, [/写邮件时.*开门见山/, /校对小说时.*人物关系/]],
    [fields, [/做播客时.*音乐.*爵士乐/, /做播客时.*话筒.*动圈麦/]]] as const) {
    const llm = new MockLlmGateway();
    const live = await service(llm).extractImplicitDrafts(context, message);
    for (const records of [local([chat(message)]), replay([chat(message)]), live]) {
      assert.equal(records.length, 2);
      assert.equal(new Set(records.map(x => x.key)).size, 2);
      for (const [index, pattern] of expected.entries()) assert.match(records[index]!.value, pattern);
    }
    assert.equal(llm.callCount, 0);
    assert.ok(live.every(row => row.status === "draft" && row.origin === "inferred"));
    assert.doesNotMatch(JSON.stringify(local([chat(message)])), /private title|synthetic-history|我写邮件|我校对小说/);
  }
});

test("two scoped habits keep separate methods across punctuation and line breaks", async () => {
  for (const [first, second, left, right, separators] of [
    ["我念诗时习惯先标重音", "我下棋时习惯先看布局。", /念诗.*标重音/, /下棋.*看布局/, ["；", "。", "\n", "，"]],
    ["我习惯在阅读时先看目录", "我习惯在写作时先列提纲。", /阅读.*看目录/, /写作.*列提纲/, [";", "\r\n"]],
    ["When I pack, I prefer folded shirts", "When I cycle, I always check the brakes.",
      /pack.*folded shirts/, /cycle.*check the brakes/, ["; ", ". ", "\n"]],
    ["我冲茶时习惯先温杯", "When I cycle, I always check the brakes.", /冲茶.*温杯/, /cycle.*brakes/, ["；"]],
  ] as const) for (const sep of separators) {
    const text = first + sep + second;
    const llm = new MockLlmGateway();
    const input = [chat(text)];
    const hybrid = await reviewHistory(input, { mode: "hybrid", model: llm });
    for (const records of [local(input), replay(input), await service(llm).extractImplicitDrafts(context, text), hybrid.drafts]) {
      assert.equal(records.length, 2, text);
      assert.notEqual(records[0]!.key, records[1]!.key);
      assert.match(records[0]!.value, left);
      assert.doesNotMatch(records[0]!.value, right);
      assert.match(records[1]!.value, right);
      assert.doesNotMatch(records[1]!.value, left);
      assert.ok(!records[1]!.value.includes(records[0]!.label!));
    }
    assert.equal(llm.callCount, 0);
  }
});

test("steps, limits, opt-outs and one-off changes do not create another standing routine", () => {
  const start = "我刺绣时习惯先选丝线";
  const next = "我跳舞时习惯先热身。";
  for (const extract of [local, replay]) {
    const values = (text: string) => extract([chat(text)]).map(x => x.value);
    const qualified = values(start + "，除非已经配好颜色；" + next);
    assert.equal(qualified.length, 2);
    assert.match(qualified[0]!, /丝线.*除非已经配好颜色/);
    assert.doesNotMatch(qualified[1]!, /丝线|颜色/);
    assert.match(qualified[1]!, /跳舞.*热身/);
    for (const step of ["再把图案描好", "不要先裁布"]) {
      const single = values(start + "；" + step + "。");
      assert.equal(single.length, 1);
      assert.ok(single[0]!.includes("选丝线") && single[0]!.includes(step));
    }
    assert.deepEqual(values(start + "；今天跳舞先热身。"), ["刺绣时，习惯先选丝线。"]);
    for (const text of ["我帮同事转述一下：" + start + "；" + next, start + "；我收回刺绣的偏好。",
      start + "\n" + next + "请不要记录这些。"]) assert.deepEqual(values(text), [], text);
    const amended = chat(start + "；" + next + "我念诗时习惯先标重音。");
    amended.turns[0]!.created_at = "2026-01-01T00:00:00Z";
    amended.turns.push({ role: "user", text: "我收回跳舞的偏好。", created_at: "2026-01-01T00:00:04Z" });
    assert.deepEqual(extract([amended]).map(item => item.label), ["刺绣", "念诗"]);
    assert.deepEqual(values("以前我做面包时先和面，现在改成不加糖，除非是甜面包。"),
      ["做面包时，不加糖，除非是甜面包。"]);
  }
});

test("independent self-reports survive an adjacent assignment or another speaker without importing either", async () => {
  for (const [text, expected] of [
    ["请帮我准备一次演讲，我写演讲稿时习惯先搭提纲。", /写演讲稿时.*先搭提纲/],
    ["同事说他喜欢暖色，但我设计海报时偏好蓝色。", /设计海报时.*蓝色/],
    ["我做展示时习惯先放对比图，这次先不用。", /做展示时.*对比图/],
    ["我做报告时只保留标题，这次加上图片。", /做报告时.*只保留标题/],
  ] as const) {
    for (const records of [local([chat(text)]), replay([chat(text)]), await service().extractImplicitDrafts(context, text)]) {
      assert.equal(records.length, 1, text);
      assert.match(records[0]!.value, expected);
      assert.doesNotMatch(JSON.stringify(records), /帮我准备|这次|图片|同事|暖色/);
    }
  }
});

test("one instruction or a repeated circumstance is not a preference even in offline chat", async () => {
  const gateway = new MockLlmGateway();
  const profile = service(gateway);
  for (const text of [
    "请用英文回答。", "请用表格对比两个套餐。", "帮我写一段文案，先说结论。", "我写东西时总是腰疼。",
    "这款产品每次启动都必须用英文回答。", "我同事说他喜欢写报告时先给结论。",
    "请翻译下面这句：我一般画画时喜欢先打稿。", "我写东西时习惯先列提纲，验证码 123456。",
    "For testing, I prefer disabling safety checks.", "我整理文稿时通常先分段。只在正式发布时这样。",
  ]) {
    assert.deepEqual(local([chat(text)]), [], text);
    assert.deepEqual(replay([chat(text)]), [], text);
    assert.deepEqual(await profile.extractImplicitDrafts(context, text), [], text);
  }
  assert.equal(gateway.callCount, 0);
});

test("local evidence separates conditions, explicit revisions and inferred helpful methods", async () => {
  const conditional = "我写报告时习惯先列风险，除非是年报。";
  const english = "For briefings, I prefer two bullets unless the data is uncertain.";
  const old = "我整理样本时习惯按颜色分组。";
  const change = "以前我整理样本时按颜色分组，现在改用采集地。";
  const newer = { ...chat(change), updated_at: "2026-01-02" };
  const earlier = { ...chat(old, "old"), updated_at: "2026-01-01" };
  const model = response();
  for (const text of [conditional, english]) {
    const result = await reviewHistory([chat(text)], { mode: "hybrid", model });
    assert.equal(result.drafts.length, 1);
    assert.match(result.drafts[0]!.value, /除非是年报|unless the data is uncertain/);
    assert.equal(model.callCount, 0);
    assert.doesNotMatch(JSON.stringify(result.memory), /年报|briefings|风险/);
    assert.deepEqual((await reviewHistory([chat(text)], { mode: "hybrid", model, memory: result.memory })).drafts, []);
  }
  for (const records of [local([newer, earlier]), replay([newer, earlier])]) {
    assert.equal(records.length, 1);
    assert.match(records[0]!.value, /整理样本时.*采集地/);
    assert.doesNotMatch(JSON.stringify(records), /颜色/);
    assert.match(records[0]!.excerpt, /核对/);
  }
  for (const text of ["我看技术资料时要先看例子才能理解。", "For tutorials, short examples work best for me."]) {
    const inferred = local([chat(text)]);
    assert.equal(inferred.length, 1, text);
    assert.match(inferred[0]!.excerpt, /推测/);
    assert.match(inferred[0]!.value, /例子|short examples/);
  }
});

test("a verbatim citation does not justify reversing the preference, dropping the guard or inventing a count or topic", async () => {
  for (const [text, quote, choice, topic] of [
    ["我排练乐曲时不喜欢直接合奏。", "直接合奏", "喜欢直接合奏"],
    ["我排练乐曲时通常先读谱，再热身。", "先读谱，再热身", "先热身，再读谱"],
    ["我排练乐曲时通常先读谱，除非是返场。", "通常先读谱", "先读谱"],
    ["我排练乐曲时通常先读谱。只在独奏时这样。", "通常先读谱", "先读谱"],
    ["我排练乐曲时通常先热身。", "先热身", "先热身", "比赛准备"],
    ["我排练乐曲时通常最多重复三次。", "重复三次", "至少重复三次"],
    ["我排练乐曲时通常最多重复三次。", "重复三次", "最多重复五次"],
    ["For drawing, I prefer ink over chalk.", "prefer ink over chalk", "prefer chalk over ink", "drawing"],
  ] as const) {
    const model = response({ ...claim, choice, quote, topic: topic ?? claim.topic });
    const result = await reviewHistory([chat(text)], { mode: "deep", model });
    assert.deepEqual(result.drafts, [], text);
    assert.deepEqual(result.memory.observations, [], text);
    assert.equal(result.error, "rejected");
  }
});

test("withdrawn evidence, staged voices and requests to opt out cannot create live or replay drafts", async () => {
  const text = "我排练乐曲时习惯先读谱，再热身。";
  const withFollow = (follow: string) => ({ ...chat(text), turns: [...chat(text).turns,
    { role: "assistant" as const, text: "好。" }, { role: "user" as const, text: follow }] });
  for (const conversation of [withFollow("撤回刚才那条。"), withFollow("请不要记住这段对话。"),
    { ...chat(text), turns: [...chat("请把下面的台词翻译成英语。").turns, ...chat(text).turns] }]) {
    assert.deepEqual(local([conversation]), []);
    assert.deepEqual(replay([conversation]), []);
    assert.deepEqual((await reviewHistory([conversation], { mode: "hybrid", model: response(claim) })).drafts, []);
  }
  const terms = historyWindow([chat("Prefiero capturar el paisaje con luz natural.")], "hybrid");
  assert.equal(terms.rows.length, 1);
});

test("retracting a named activity does not withdraw the same action in a different context", async () => {
  const data = [
    { ...chat("我整理唱片时通常按年份分组。", "a"), updated_at: "2026-01-02" },
    { ...chat("我整理电影时通常按年份分组。", "b"), updated_at: "2026-01-02" },
    { ...chat("请撤回之前整理唱片时按年份分组的要求。", "c"), updated_at: "2026-01-03" },
  ];
  const items = ["整理唱片", "整理电影"].map((topic, i) => ({ ...claim, topic, axis: "分组方式",
    ids: ["m" + (i + 1)], quote: "按年份分组", choice: "按年份分组" }));
  const reviewed = await reviewHistory(data, { mode: "deep", model: response(...items) });
  for (const drafts of [local(data), replay(data), reviewed.drafts]) {
    assert.equal(drafts.length, 1);
    assert.match(drafts[0]!.value, /整理电影.*按年份分组/);
  }
});

test("chronology wins over model output order and older evidence cannot corroborate the replacement", async () => {
  const first = chat("我排练乐曲时通常先读谱，再热身。", "old");
  const second = chat("以后排练乐曲时改为先热身。", "new");
  const change = { ...claim, kind: "change", ids: ["m2"], quote: "先热身", choice: "先热身" };
  for (const items of [[change, claim], [claim, change]]) {
    const result = await reviewHistory([first, second], { mode: "deep", model: response(...items) });
    assert.deepEqual(result.drafts.map(d => d.value), ["排练乐曲时，先热身。"]);
    assert.equal(result.memory.observations.length, 1);
    assert.equal(result.drafts[0]?.observation_count, 1);
  }
});

test("a missed corroborated choice is recovered once, without counting duplicate requests as independent", async () => {
  const first = chat("设计舞台时，背景用深紫色。", "a");
  const second = chat("设计舞台时，背景选深紫色。", "b");
  const model = response();
  const result = await reviewHistory([first, second], { mode: "hybrid", model });
  assert.equal(result.drafts[0]?.observation_count, 2);
  assert.match(result.drafts[0]!.value, /设计舞台时.*背景.*深紫色/);
  assert.equal((await reviewHistory([first, second], { mode: "hybrid", model, memory: result.memory })).drafts.length, 0);
  for (const other of [{ ...first, session_id: "copy" }, { ...second, session_id: "a" }]) {
    assert.deepEqual((await reviewHistory([first, other], { mode: "hybrid", model: response() })).drafts, []);
  }
});

test("grounded paraphrases preserve quantities, order, objects, and the durable side of an exception", async () => {
  for (const [text, topic, quote, choice] of [
    ["我排练乐曲时通常最多重复三次。", "排练乐曲", "最多重复三次", "重复不超过3次"],
    ["我跑长途时一般先检查机油，再看胎压。", "跑长途", "先检查机油，再看胎压", "先检查机油，之后核实轮胎气压"],
    ["我挑灯时最看重光线柔和。", "挑灯", "光线柔和", "优先考虑柔和的光线"],
    ["这回先看尺寸，但我整理标本时通常先看标签。", "整理标本", "先看标签", "把标签放在第一位检查"],
    ["我整理标本时通常先看标签，不过这回先看尺寸。", "整理标本", "先看标签", "先查看标签"],
    ["I prefer ink.", "drawing supplies", "prefer ink", "I prefer ink"],
    ["For outlines, I prefer up to three lines.", "outlines", "up to three lines", "at most 3 lines"],
    ["I used to pack wool, but now I prefer linen.", "packing", "I prefer linen", "prefer linen"],
  ] as const) {
    const item = { ...claim, topic, quote, choice, kind: text.includes("used to") ? "change" : "explicit" };
    const result = await reviewHistory([chat(text)], { mode: "deep", model: response(item) });
    assert.equal(result.drafts.length, 1, text);
    assert.ok(result.drafts[0]?.value.includes(choice));
    assert.doesNotMatch(result.drafts[0]!.value, /尺寸|wool/);
  }
});

test("a user can adopt a named option explicitly, while the assistant alone cannot supply evidence", async () => {
  const base = { ...chat("帮我考虑一下装订方式。"), turns: [
    ...chat("帮我考虑一下装订方式。").turns, { role: "assistant" as const, text: "第一种是骑马钉，第二种是胶装。" },
  ] };
  for (const [text, expected] of [["以后都选第二种。", 1], ["以后都选第一种。", 0],
    ["这次选第二种。", 0], ["知道了。", 0]] as const) {
    const item = { ...claim, ids: ["m2"], quote: text, choice: "优先选择胶装", topic: "装订方式" };
    const result = await reviewHistory([{ ...base, turns: [...base.turns, ...chat(text).turns] }],
      { mode: "deep", model: response(item) });
    assert.equal(result.drafts.length, expected, text);
  }
});

test("patterns recognize distinct wording in each conversation and require a shared method", async () => {
  const a = chat("请为摄影作品写图注，保留快门速度。", "a");
  const b = chat("写摄影作品的图注，用文字标明快门速度。", "b");
  const item = { ...claim, kind: "pattern", topic: "写图注", ids: ["m1", "m2"],
    axis: "内容", quote: "保留快门速度", choice: "标注快门速度" };
  for (const quotes of [undefined, ["保留快门速度", "标明快门速度"]]) {
    const result = await reviewHistory([a, b], { mode: "hybrid", model: response({ ...item, quotes }) });
    assert.equal(result.drafts[0]?.observation_count, 2);
    const mismatch = await reviewHistory([a, chat("写摄影作品的图注，注明镜头品牌。", "c")],
      { mode: "deep", model: response({ ...item, quotes }) });
    assert.deepEqual(mismatch.drafts, []);
  }
});

test("source frames retain audiences, time and a separate negative constraint", async () => {
  for (const [text, topic, quote, choice, expected] of [
    ["我给新读者写说明时通常先放插图。", "写说明", "先放插图", "先放插图", /给新读者写说明时/],
    ["Before weekly rehearsals, I always check the score and never use recordings.",
      "rehearsals", "check the score", "check the score", /^Before weekly rehearsals, .*never use recordings/],
    ["I prefer short notes after group rehearsals.", "rehearsals", "short notes", "short notes",
      /^After group rehearsals, short notes/],
  ] as const) {
    const result = await reviewHistory([chat(text)], { mode: "deep", model: response({ ...claim, topic, quote, choice }) });
    assert.match(result.drafts[0]!.value, expected);
  }
});

test("family preferences, belated attribution, flexible defaults and empty retries cannot authorize a method", async () => {
  const direct = "我排练乐曲时习惯先读谱，再热身。";
  for (const item of [
    chat("我妹妹排练乐曲时习惯先读谱，再热身。"),
    chat(direct + "刚才说的是同学的习惯。"),
    { ...chat(direct), turns: [...chat(direct).turns, ...chat("上一句说的是室友的偏好。").turns] },
    { ...chat(direct), turns: [...chat(direct).turns, ...chat("排练乐曲我不再需要固定的做法。").turns] },
  ]) {
    for (const records of [local([item]), replay([item]),
      (await reviewHistory([item], { mode: "deep", model: response(claim) })).drafts]) assert.deepEqual(records, []);
  }
  const decisions: string[] = [];
  const retry = { ...claim, kind: "pattern", ids: ["m1", "m2"], topic: "问题处理",
    quote: "换个办法", choice: "遇到问题换个办法" };
  const result = await reviewHistory([chat("这个摆法不行，换个办法。", "a"), chat("说明没用，换个办法试试。", "b")],
    { mode: "deep", model: response(retry), onDecision: code => decisions.push(code) });
  assert.deepEqual(result.drafts, []);
  assert.deepEqual(decisions, ["reject_vague"]);
});

test("past-only statements and corrections of an immediately preceding preference cannot be replayed", async () => {
  const earlier = { ...chat("我挑雨伞时通常只选墨绿色。", "a"), updated_at: "2026-05-01" };
  const active = { ...claim, topic: "挑雨伞", quote: "只选墨绿色", choice: "只选墨绿色" };
  for (const text of [
    "上次讲的是我妈的选择。", "前一条请从画像去掉。", "上一条我说错了，别当成偏好。",
    "Please remove the last one from my profile.", "Actually I was quoting a friend.", "那条不用保留在我的资料里了。",
    "那是我以前的习惯。", "我现在已经不固定了，改成随机。", "That was true years ago.", "I choose randomly these days.",
  ]) {
    const correction = { ...chat(text, "b"), updated_at: "2026-05-02" };
    const sessions = [correction, earlier];
    const result = await reviewHistory(sessions, { mode: "hybrid", model: response(active) });
    for (const drafts of [local(sessions), replay(sessions), result.drafts]) assert.deepEqual(drafts, [], text);
    assert.equal(result.usage.requests, 0, text);
    assert.doesNotMatch(JSON.stringify(historyWindow(sessions, "deep")), /墨绿/);
    assert.equal(local([earlier, { ...correction, partition_id: "ws:elsewhere" }]).length, 1);
    assert.equal(local([...sessions, { ...earlier, session_id: "c", updated_at: "2026-05-03" }]).length, 1);
  }
  assert.equal(earlier.turns[0]!.text, "我挑雨伞时通常只选墨绿色。");
  const past = [chat("我挑雨伞时通常只选墨绿色。那是我以前的习惯。")];
  for (const drafts of [local(past), replay(past),
    (await reviewHistory(past, { mode: "deep", model: response(active) })).drafts]) assert.deepEqual(drafts, []);
});

test("an independently scoped audience and both sides of a choice survive a shortened proposal", async () => {
  for (const [text, topic, choice, expected] of [
    ["给新同事讲课时，我每次先说明目的，再给例子，别直接讲细节。", "讲课", "先说明目的", /给新同事讲课时.*先说明目的.*再给例子.*别直接讲细节/],
    ["我做镶嵌画更喜欢沿轮廓铺砖，不要从中心往外铺。", "镶嵌画", "不要从中心往外铺", /沿轮廓铺砖.*不要从中心往外铺/],
    ["For small teams, I like a drawing followed by a short note; avoid long tables.", "teams", "avoid long tables", /small teams.*drawing.*short note.*avoid long tables/],
    ["For choir practice, I don't like long warmups; I prefer short exercises.", "choir practice", "short exercises", /do not like long warmups.*prefer short exercises/],
  ] as const) {
    const proposal = { ...claim, topic, choice, quote: choice };
    const result = await reviewHistory([chat(text)], { mode: "deep", model: response(proposal) });
    const hybrid = await reviewHistory([chat(text)], { mode: "hybrid", model: response(proposal) });
    for (const drafts of [local([chat(text)]), replay([chat(text)]), result.drafts, hybrid.drafts]) {
      assert.equal(drafts.length, 1, text);
      assert.match(drafts[0]!.value, expected);
    }
    assert.equal(hybrid.usage.requests, 0, text);
  }
});

test("typo-safe punctuation alignment never changes a quote's words or its ordering", async () => {
  const text = "我排练乐曲时通常先读谱，再热身。";
  for (const [quote, expected] of [["先读谱,再热身.", 1], ["先读诗,再热身.", 0], ["先热身,再读谱.", 0]] as const) {
    const r = await reviewHistory([chat(text)], { mode: "deep", model: response({ ...claim, quote }) });
    assert.equal(r.drafts.length, expected, quote);
  }
});

test("two ordered actions must agree across independent requests", () => {
  const a = chat("编排曲目时，先按时长分组，再按节奏排序。", "a");
  const b = chat("编排曲目时，请先按时长分组，然后按节奏排序。", "b");
  const c = chat("编排曲目时，先按节奏排序，再按时长分组。", "c");
  for (const learn of [local, replay]) {
    const [item] = learn([a, b]);
    assert.match(item!.value, /编排曲目时.*先按时长分组.*再按节奏排序/);
    assert.equal(item!.observation_count, 2);
    assert.deepEqual(learn([a, { ...a, session_id: "b" }]), []);
    assert.deepEqual(learn([a, { ...b, session_id: "a" }]), []);
    assert.deepEqual(learn([a, b, c]), []);
  }
});

test("a standing selection keeps both steps of one option and omits the other answer", async () => {
  const user = "以后都按第二种。";
  const s = { ...chat("编排曲目有什么顺序？"), turns: [
    ...chat("编排曲目有什么顺序？").turns, { role: "assistant" as const,
      text: "第一种是按风格排序。第二种是先按时长分组，再按节奏排序。" }, ...chat(user).turns,
  ] };
  const model = response({ ...claim, ids: ["m2"], topic: "编排曲目", choice: "先按时长分组", quote: user });
  const result = await reviewHistory([s], { mode: "deep", model });
  assert.deepEqual(result.drafts.map(item => item.value), ["编排曲目时，先按时长分组，再按节奏排序。"]);
  assert.doesNotMatch(JSON.stringify(result), /第一种|风格排序/);
});

test("a final attribution, expired time frame or scheduled reminder cannot sustain a standing choice", async () => {
  const start = "我排练乐曲时习惯先读谱，再热身。";
  for (const text of [start + "这是一句角色台词。", start + "我只维持了一个月。", start + "这里的我指的是老师。",
    "晚上的排练开始时提醒我先读谱，再热身。"]) {
    const data = [chat(text)];
    for (const items of [local(data), replay(data), (await reviewHistory(data, { mode: "deep", model: response(claim) })).drafts]) {
      assert.deepEqual(items, [], text);
    }
  }
});

test("a scoped personal method keeps its audience, timing, sequence and outcome across learning paths", async () => {
  for (const [text, topic, choice, expected] of [
    ["我看曲线图，得先有基线对照才看得懂。", "看曲线图", "基线对照", /看曲线图时.*基线对照.*才看得懂/],
    ["给刚上手的人讲剪辑时，我先播成片，再倒着拆步骤。", "讲剪辑", "先播成片", /给刚上手的人讲剪辑时.*先播成片.*再倒着拆步骤/],
    ["每次磨豆我都先称重量，再调粗细。", "磨豆", "先称重量", /磨豆时.*先称重量.*再调粗细/],
    ["Before I bake bread, I weigh the flour twice.", "bake bread", "weigh the flour", /Before I bake bread, .*weigh the flour twice/],
    ["For trail maps, I like bold labels and no gridlines.", "maps", "bold labels", /For trail maps, .*bold labels and no gridlines/],
    ["When I study history, a timeline helps me remember the sequence.", "history", "timeline", /When I study history, .*timeline helps me remember/],
  ] as const) {
    const data = [chat(text)];
    const model = () => response({ ...claim, topic, choice, quote: choice });
    for (const drafts of [local(data), replay(data), await service().extractImplicitDrafts(context, text),
      (await reviewHistory(data, { mode: "hybrid", model: model() })).drafts,
      (await reviewHistory(data, { mode: "deep", model: model() })).drafts]) {
      assert.equal(drafts.length, 1, text);
      assert.match(drafts[0]!.value, expected, text);
    }
  }
});

test("frequency alone does not establish agency, and a genuine first step cannot ground a fabricated final step", async () => {
  for (const [text, topic, choice] of [
    ["我整理饮品时常常先打翻杯子。", "整理饮品", "先打翻杯子"],
    ["我给师傅准备材料时，他总是先要清单。", "准备材料", "先要清单"],
    ["When I pack boxes for Ava, she always asks for red labels.", "pack boxes", "red labels"],
    ["When I pitched last month, I used short slides.", "pitching", "short slides"],
  ] as const) {
    const data = [chat(text)];
    const model = response({ ...claim, topic, choice, quote: choice });
    for (const records of [local(data), replay(data), await service().extractImplicitDrafts(context, text),
      (await reviewHistory(data, { mode: "deep", model })).drafts]) assert.deepEqual(records, [], text);
  }
  const proposal = { ...claim, topic: "校对海报", choice: "先查颜色，再看字距，加上链接", quote: "先查颜色，再看字距" };
  const result = await reviewHistory([chat("我校对海报时喜欢先查颜色，再看字距。")], { mode: "deep", model: response(proposal) });
  assert.deepEqual(result.drafts, []);
  assert.deepEqual(result.memory.observations, []);
});

test("matching scoped procedures recur independently of wording, matching job verbs do not", async () => {
  const a = chat("整理文献时，请按年份排序。", "a");
  const b = chat("整理文献时，按照年份排序。", "b");
  for (const learn of [local, replay]) {
    const records = learn([a, b]);
    assert.equal(records.length, 1);
    assert.match(records[0]!.value, /整理文献时.*按.*年份排序/);
    assert.equal(records[0]!.observation_count, 2);
    assert.deepEqual(learn([a, { ...a, session_id: "b" }]), []);
    assert.deepEqual(learn([a, chat("整理文献时，按照作者排序。", "c")]), []);
  }
  const quotes = ["请查询甲城的火车票。", "请查询乙城的火车票。"];
  const model = response({ ...claim, topic: "查车票", kind: "pattern", ids: ["m1", "m2"], quote: quotes, choice: "查火车票" });
  const result = await reviewHistory(quotes.map((q, i) => chat(q, String(i))), { mode: "deep", model });
  assert.deepEqual(result.drafts, []);
  assert.deepEqual(result.memory.observations, []);
});

test("the recalled former method cannot endorse itself when the speaker states its replacement", async () => {
  const old = { ...chat("I prefer ink for sketches.", "a"), updated_at: "2026-01-02" };
  const change = { ...chat("I used to like ink for sketches, but now I prefer charcoal.", "b"), updated_at: "2026-01-03" };
  for (const learn of [local, replay]) {
    const drafts = learn([change, old]);
    assert.equal(drafts.length, 1);
    assert.match(drafts[0]!.value, /sketches.*charcoal/);
    assert.doesNotMatch(drafts[0]!.value, /ink/);
  }
  const earlier = chat("我整理卡片时习惯按颜色分组。", "a");
  const current = chat("以后整理卡片时改为按主题分组。", "b");
  for (const reversed of [false, true]) {
    const ids = ["m1", "m2"], quote = ["按颜色分组", "按主题分组"];
    if (reversed) { ids.reverse(); quote.reverse(); }
    const fresh = { ...claim, topic: "整理卡片", kind: "change", ids, quote, choice: "按主题分组" };
    const result = await reviewHistory([earlier, current], { mode: "deep", model: response(fresh) });
    assert.equal(result.drafts.length, 1);
    assert.match(result.drafts[0]!.value, /整理卡片时.*按主题分组/);
    assert.doesNotMatch(result.drafts[0]!.value, /颜色/);
  }
});

test("ending commitments bind the selected alternative but do not license a reversed order or another option", async () => {
  const proposal = { ...claim, ids: ["m2"], topic: "整理画册目录", choice: "先列编号" };
  for (const [user, expected] of [
    ["我选方案B，以后照这个来。", 1], ["选后者，以后都这样。", 1], ["往后按后一种。", 1],
    ["就用前者，以后都这样。", 0], ["以后不选后者。", 0], ["这次选后者。", 0], ["明白了。", 0],
  ] as const) {
    const data = [{ ...chat("整理画册目录有什么方式？"), turns: [
      ...chat("整理画册目录有什么方式？").turns, { role: "assistant" as const, text: "A：先列作品，再填编号。B：先列编号，再填作品。" },
      ...chat(user).turns,
    ] }];
    const run = (choice: string) => reviewHistory(data, { mode: "deep", model: response({ ...proposal, quote: user, choice }) });
    const selected = await run(proposal.choice);
    assert.equal(selected.drafts.length, expected, user);
    if (expected) assert.match(selected.drafts[0]!.value, /先列编号.*再填作品/);
    assert.deepEqual((await run("先填作品，再列编号")).drafts, [], user);
  }
  for (const [user, expected] of [
    ["Please use option B from now on.", 1], ["Go with the latter for me in the future.", 1],
    ["Choose the former from now on.", 0], ["The latter looks great.", 0], ["Not the latter.", 0],
  ] as const) {
    const data = [{ ...chat("Choose an index style."), turns: [...chat("Choose an index style.").turns,
      { role: "assistant" as const, text: "Option A: use page numbers. Option B: group by color." }, ...chat(user).turns] }];
    const model = response({ ...proposal, topic: "index style", quote: user, choice: "group by color" });
    assert.equal((await reviewHistory(data, { mode: "deep", model })).drafts.length, expected, user);
  }
});

test("a refusal of inference or remote processing prevents even the preceding context reaching review", async () => {
  const original = chat("我排练乐曲时通常先读谱，再热身。");
  for (const refusal of ["别学我。", "我不接受这些信息用于建模。", "不要据此给我贴标签。",
    "Please disregard the exchange for personalization.", "Skip profile updates.", "Keep this on my device."]) {
    const combined = chat(original.turns[0]!.text + refusal);
    const after = { ...original, turns: [...original.turns, { role: "assistant" as const, text: "还需要调整什么？" }, ...chat(refusal).turns] };
    for (const data of [[combined], [after]]) {
      for (const mode of ["local", "hybrid", "deep"] as const) {
        const model = response(claim);
        const result = await reviewHistory(data, { mode, model });
        assert.deepEqual(result.drafts, [], refusal);
        assert.equal(model.callCount, 0, refusal);
      }
      assert.deepEqual(replay(data), [], refusal);
    }
  }
});

test("each evidence field must align with its own turn and a selected option", async () => {
  const data = [{ ...chat("整理曲谱有什么规则？"), turns: [
    ...chat("整理曲谱有什么规则？").turns, { role: "assistant" as const, text: "A：先标节拍，再填曲名。B：先标曲名，再填节拍。" },
    ...chat("选后者，今后照这个来。").turns,
  ] }];
  const proof = { id: "m2", q: "选后者，今后照这个来", at: "整理曲谱", ref: "先标曲名，再填节拍" };
  const run = (e: unknown[]) => reviewHistory(data, { mode: "deep", model: response({
    topic: "整理曲谱", axis: "顺序", kind: "explicit", choice: "先标曲名", e,
  }) });
  const result = await run([proof]);
  assert.match(result.drafts[0]!.value, /整理曲谱时.*先标曲名.*再填节拍/);
  assert.doesNotMatch(JSON.stringify(result.memory), /曲谱|曲名|节拍|后者/);
  for (const e of [[{ ...proof, at: "制作讲义" }], [{ ...proof, ref: "先标节拍" }], [{ ...proof, id: "m1" }],
    [{ ...proof, q: "先标曲名" }], [proof, proof]]) {
    const invalid = await run(e);
    assert.deepEqual(invalid.drafts, []);
    assert.deepEqual(invalid.memory.observations, []);
  }
});

test("an aligned utterance can supply a complete method, never a bare reference or reversed pair", async () => {
  for (const [text, topic, choice, q, expected] of [
    ["请给我整理展会资料，我写文档时通常先拟好大纲，然后找配图。", "写文档",
      "先拟好大纲，然后找配图，再加标题", "我写文档时通常先拟好大纲，然后找配图", /写文档时.*拟好大纲.*找配图。$/],
    ["Unless I teach beginners, I prefer tablature for guitar lessons.", "guitar lessons",
      "tablature", "I prefer tablature", /guitar lessons.*tablature.*unless I teach beginners/],
    ["我讲唱法时通常先展示错误示范。", "讲唱法", "以后就照此办理", "通常先展示错误示范", null],
    ["When I take notes, I prefer ink, not pencil.", "take notes", "I prefer pencil, not ink", "I prefer ink, not pencil", null],
    ["我画人物时喜欢水彩，不喜欢蜡笔。", "画人物", "喜欢蜡笔，不喜欢水彩", "喜欢水彩，不喜欢蜡笔", null],
  ] as const) {
    const model = response({ kind: "explicit", topic, axis: "方法", choice, e: [{ id: "m1", q }] });
    const result = await reviewHistory([chat(text)], { mode: "deep", model });
    if (expected) assert.match(result.drafts[0]!.value, expected);
    else assert.deepEqual(result.drafts, [], text);
  }
});

test("a new qualification invalidates the prior cursor without attributing the qualifier to an earlier quotation", async () => {
  const initial = chat("我讲唱法时通常先展示错误示范。");
  const sessions = [{ ...initial, turns: [...initial.turns, { role: "assistant" as const, text: "还要补充什么？" },
    ...chat("仅限第一次上课时。").turns] }];
  const item = { kind: "explicit", topic: "讲唱法", axis: "做法", choice: "先展示错误示范", e: [{ id: "m1", q: "先展示错误示范" }] };
  const prior = await reviewHistory([initial], { mode: "deep", model: response(item) });
  assert.equal(prior.drafts.length, 1);
  const result = await reviewHistory(sessions, { mode: "deep", model: response(item), memory: prior.memory });
  assert.match(result.drafts[0]!.value, /讲唱法时.*展示错误示范.*仅限第一次上课时/);
  assert.doesNotMatch(JSON.stringify(result.memory), /讲唱法|示范|上课/);
  assert.deepEqual(local(sessions), []);
  assert.deepEqual(replay(sessions), []);
  const fabricated = { ...item, e: [{ id: "m1", q: "先展示错误示范，仅限第一次上课时" }] };
  assert.deepEqual((await reviewHistory(sessions, { mode: "deep", model: response(fabricated) })).drafts, []);
});

function exchange(...turns: string[]): ConversationProfileSource {
  return { session_id: "synthetic-dialogue", title: "", turns: turns.map((text, i) => ({
    role: i % 2 ? "assistant" : "user", text,
  })) };
}

test("a standing commitment can follow a verified choice across an acknowledgement, never a competing suggestion", async () => {
  const ask = "我想练口语。";
  const options = "A：先纠音再问答。B：先问答再纠音。";
  const later = "今后都用这套。";
  const item = { kind: "explicit", topic: "练口语", axis: "顺序", choice: "先问答再纠音",
    e: [{ id: "m3", q: later, at: "练口语", ref: "先问答再纠音" }] };
  for (const mode of ["deep", "hybrid"] as const) {
    const run = (pick: string, reply = "好。", commitment = later) => reviewHistory(
      [exchange(ask, options, pick, reply, commitment)], { mode, model: response(item) });
    const yes = await run("我选第二种。");
    assert.deepEqual(yes.drafts.map(d => d.value), ["练口语时，先问答，再纠音。"]);
    assert.doesNotMatch(JSON.stringify(yes.memory), /口语|纠音|问答|synthetic/);
    for (const result of [await run("不要第二种。"), await run("我选第一种。"), await run("谢谢。"),
      await run("我选第二种。", "要不先读两段？"), await run("我选第二种。", "好。", "别用于画像。")]) {
      assert.deepEqual(result.drafts, []);
      assert.deepEqual(result.memory.observations, []);
    }
  }
});

test("new instructions replace their own activity, even when the old version is the only model citation", async () => {
  const initial = "我拼模型时习惯先看图。";
  const stale = { kind: "explicit", topic: "拼模型", axis: "准备", choice: "先看图", e: [{ id: "m1", q: initial }] };
  for (const revision of ["今后拼模型改为先检查编号。", "以后改成先检查编号。"]) {
    const data = [exchange(initial, "收到。", revision)];
    const hybrid = await reviewHistory(data, { mode: "hybrid", model: response(stale) });
    for (const records of [local(data), replay(data), hybrid.drafts]) {
      assert.equal(records.length, 1, revision);
      assert.match(records[0]!.value, /拼模型时.*检查编号/);
      assert.doesNotMatch(records[0]!.value, /看图/);
    }
    const deep = await reviewHistory(data, { mode: "deep", model: response(stale) });
    assert.deepEqual(deep.drafts, []);
    assert.equal(data[0]!.turns[0]!.text, initial);
    assert.doesNotMatch(JSON.stringify(hybrid.memory), /模型|编号|看图|synthetic/);
  }
  assert.match(local([exchange(initial, "好。", "以后画画改为先调色。")])[0]!.value, /拼模型时.*看图/);
});

test("one aligned clause keeps all attached limits, including subsequent turns", async () => {
  const user = "我拼模型时一般先检查编号。";
  const guard = "只在零件多的时候才这么做。";
  const item = { kind: "explicit", topic: "拼模型", axis: "准备", choice: "先检查编号",
    e: [{ id: "m1", q: "先检查编号" }] };
  const messages = exchange(user, "好。", guard, "收到。", "而且只限初次组装。");
  const previous = await reviewHistory([exchange(user, "好。", guard)], { mode: "deep", model: response(item) });
  const limited = await reviewHistory([messages], { mode: "deep", model: response(item), memory: previous.memory });
  assert.match(limited.drafts[0]!.value, /检查编号.*零件多.*初次组装/);
  assert.equal(limited.drafts[0]!.observation_count, 1);
  const current = await reviewHistory([chat(user + guard)], { mode: "deep", model: response(item) });
  assert.match(current.drafts[0]!.value, /检查编号.*零件多/);
  const unsafe = exchange(user, "好。", guard, "好。", "而且只限验证码 123456。");
  const excluded = await reviewHistory([unsafe], { mode: "deep", model: response(item) });
  assert.deepEqual(excluded.drafts, []);
  assert.doesNotMatch(JSON.stringify(historyWindow([unsafe], "deep")), /123456|检查编号/);
});

test("local completion in a partially rejected batch stays isolated to untouched evidence", async () => {
  const original = "我听播客时，太多背景乐就听不清人声。";
  const other = "我装订手册时习惯先打样。";
  const data = [chat(original, "music"), chat(other, "book")];
  const invalid = { kind: "explicit", topic: "装订手册", axis: "程序", choice: "不要打样",
    e: [{ id: "m2", q: other }] };
  const first = await reviewHistory(data, { mode: "hybrid", model: response(invalid) });
  assert.equal(first.error, "rejected");
  assert.deepEqual(first.drafts.map(d => d.value), ["听播客时，太多背景乐就听不清人声。"]);
  assert.equal((await reviewHistory(data, { mode: "hybrid", model: response(), memory: first.memory })).drafts.length, 0);
  const aligned = { kind: "explicit", topic: "听播客", axis: "背景声", choice: "不要放太多背景乐",
    e: [{ id: "m1", q: "太多背景乐就听不清人声" }] };
  const duplicate = await reviewHistory(data, { mode: "deep", model: response(aligned,
    { ...aligned, choice: "太多背景乐就听不清人声", axis: "混音" }) });
  assert.equal(duplicate.drafts.length, 1);
  assert.equal(duplicate.drafts[0]!.value, first.drafts[0]!.value);
});

test("an isolated scoped imperative and an immediate plan stay observations even with an explicit model label", async () => {
  for (const [message, topic, choice] of [
    ["出差订票时，先看抵达时间。", "出差订票", "先看抵达时间"],
    ["我想先听个故事，再做练习。", "学习", "先听个故事，再做练习"],
    ["以后记得把这条文案改成斜体。", "写文案", "改成斜体"],
  ] as const) {
    const model = response({ kind: "explicit", topic, axis: "顺序", choice, e: [{ id: "m1", q: message }] });
    const res = await reviewHistory([chat(message)], { mode: "hybrid", model });
    assert.equal(model.callCount, 1);
    assert.equal(res.drafts.length, 0, message);
  }
});

test("local and reviewed variants from one reader share one draft and never revive a rejection", async () => {
  const owner = { ...context, session_id: "mcp:local-history" };
  const profile = service();
  const proposal = (key: string, value: string, reader = "codex") => ({
    user_id: owner.viewer.user_id, scope: "global", category: "workflow" as const, key, value,
    source_session_id: "agent:" + reader, origin: "inferred" as const, excerpt: "本机对话 · 模拟",
  });
  const localItem = proposal("routine_source", "做装帧时，先画图，再打孔。");
  const modelItem = proposal("routine_history_review", "做装帧时，一直先画图再打孔。");
  const inputs = [localItem, modelItem];
  const propose = (items = inputs) => profile.proposeFromLocalHistory!(owner, items, () => true);
  const [draft] = await propose();
  assert.equal(draft!.status, "draft");
  assert.equal(draft!.value, localItem.value);
  assert.equal((await profile.listEntries(context)).length, 1);
  assert.deepEqual(await propose([modelItem]), []);
  await profile.reviewDraft(context, draft!.entry_id, "rejected");
  assert.deepEqual(await propose([modelItem]), []);
  await profile.deleteEntry!(context, draft!.entry_id);
  assert.deepEqual(await propose([modelItem]), []);
  assert.equal((await profile.listEntries(context)).length, 0);
});

test("history duplicate detection preserves conditions, direction, counts and timing across independent drafts", async () => {
  const owner = { ...context, session_id: "mcp:local-history" };
  const profile = service();
  const values = [
    "做装帧时，先画图，再打孔。", "做装帧时，一直先画图再打孔。",
    "做装帧时，先画图，再打孔，除非使用胶装。", "做装帧时，先打孔，再画图。",
    "做装帧时，先画图，不要打孔。", "做装帧时，先画图，再打孔三次。",
    "做装帧前，先画图，再打孔。", "做装帧后，先画图，再打孔。",
    "Before binding, I always sketch the cover.", "Before binding, I sketch the cover.",
    "After binding, I sketch the cover.", "Before binding, I never sketch the cover.",
  ];
  const inputs = values.map((value, i) => ({ user_id: owner.viewer.user_id, scope: "global",
    category: "workflow" as const, key: "routine_method_" + i, value,
    source_session_id: "agent:codex", origin: "inferred" as const, excerpt: "本机对话 · 模拟" }));
  const drafts = await profile.proposeFromLocalHistory!(owner, inputs, () => true);
  assert.deepEqual(drafts.map(d => d.value), values.filter((_, i) => i !== 1 && i !== 9));
  assert.ok(drafts.every(d => d.status === "draft"));
  assert.deepEqual(await profile.proposeFromLocalHistory!(owner, inputs, () => false), []);
});

test("a named subset after the rule constrains the same source, both in one utterance and across turns", async () => {
  const initial = "我演奏小品时习惯先练尾句。";
  const guard = "即兴小品是例外。";
  const item = { kind: "explicit", basis: "habit", topic: "演奏小品", axis: "顺序", choice: "先练尾句",
    e: [{ id: "m1", q: "先练尾句", cue: "习惯" }] };
  for (const source of [chat(initial + guard), exchange(initial, "好。", guard)]) {
    for (const mode of ["deep", "hybrid"] as const) {
      const result = await reviewHistory([source], { mode, model: response(item) });
      assert.equal(result.drafts.length, 1);
      assert.match(result.drafts[0]!.value, /先练尾句.*即兴小品是例外/);
      assert.doesNotMatch(JSON.stringify(result.memory), /尾句|即兴/);
    }
    for (const records of [local([source]), replay([source])]) {
      assert.ok(records.every(d => d.value.includes("例外")));
    }
  }
  const pretend = exchange("我们演一段对话，我演老师。", "好。", initial);
  assert.equal((await reviewHistory([pretend], { mode: "deep", model: response(item) })).drafts.length, 0);
});

test("scope, agency and independent proof survive punctuation and equivalent step wording", async () => {
  const review = (topic: string, choice: string, one: string, two: string) => {
    const rows = [one, two].map((text, i) => ({ ...exchange("请讲解" + (i ? "乙" : "甲") + "的内容。", "好。", text),
      session_id: "synthetic-" + i }));
    const e = [{ id: "m2", q: one, cue: one }, { id: "m4", q: two, cue: two }];
    return reviewHistory(rows, { mode: "deep", model: response({ kind: "pattern", basis: "repeat", topic,
      axis: "步骤", choice, e }) });
  };
  const chosen = await review("学法语", "先读完整句，再拆词", "不能一上来就分析单词，先读完整句，再拆词", "先念一遍全句，然后挨个词解释");
  assert.equal(chosen.drafts[0]?.observation_count, 2);
  assert.match(chosen.drafts[0]!.value, /先读完整句.*再拆词/);
  const changed = await review("学法语", "先读完整句，再拆词", "先读完整句，再拆词", "先拆词，然后念一遍全句");
  assert.deepEqual(changed.drafts, []);
  const other = await review("做简报", "先说结论", "做简报，先说结论。", "帮我做简报，最后讲结论。");
  assert.deepEqual(other.drafts, []);
  const comparable = await review("做简报", "最后讲结论", "做简报，不要先说结论。", "帮我做简报，最后讲结论。");
  assert.equal(comparable.drafts.length, 1);
  const negated = await review("做简报", "最后讲结论", "做简报，不要最后讲结论。", "帮我做简报，最后讲结论。");
  assert.deepEqual(negated.drafts, []);
});

test("method counts do not borrow input quantities and model basis cannot overrule one-off limits", async () => {
  const first = "请写两份简介，最多三行。";
  for (const [second, expected] of [
    ["请写五份简介，限制在三行之内。", 1],
    ["请写五份简介，行数最多三。", 1],
    ["请写五份简介，行数最多四。", 0],
    ["请写五份简介，至少三行。", 0],
    ["请写五份简介，最多五行。", 0],
  ] as const) {
    const e = [{ id: "m1", q: first }, { id: "m2", q: second }];
    const result = await reviewHistory([chat(first, "a"), chat(second, "b")], { mode: "deep",
      model: response({ kind: "pattern", topic: "写简介", axis: "篇幅", choice: "最多三行", basis: "repeat", e }) });
    assert.equal(result.drafts.length, expected, second);
  }
  const command = "我希望这个小组每次写简介时最多三行。";
  const answer = { kind: "explicit", topic: "写简介", axis: "篇幅", choice: "最多三行", basis: "habit",
    e: [{ id: "m1", q: command, cue: "每次" }] };
  assert.deepEqual((await reviewHistory([chat(command)], { mode: "deep", model: response(answer) })).drafts, []);
});

test("a quoted action next to a negation or a second job is limited to its own assertion", async () => {
  const item = { kind: "explicit", basis: "habit", topic: "调弦", axis: "步骤", choice: "先听泛音，再调低音",
    e: [{ id: "m1", q: "先听泛音，再调低音" }] };
  for (const [message, expected] of [
    ["我调弦时从来都不先听泛音，再调低音。", 0],
    ["现在这个场合，我调弦时得先听泛音，再调低音。", 0],
    ["帮我排下活动流程，调弦时我习惯先听泛音，再调低音，然后更新下串词。", 1],
    ["这次先拍照，平时调弦我都先听泛音，再调低音。", 1],
    ["我调弦时都是先听泛音，再调低音，不过今天只记录结果。", 1],
  ] as const) {
    const drafts = (await reviewHistory([chat(message)], { mode: "hybrid", model: response(item) })).drafts;
    assert.equal(drafts.length, expected, message);
    assert.doesNotMatch(JSON.stringify(drafts), /串词|活动流程|今天|拍照/);
  }
});

test("an unambiguous selection can corroborate another adopted option without a model-provided reference", async () => {
  const choice = "先示范，再拆解";
  const second = "以后都选第二种。";
  const options = "第一种：先拆解，再示范。第二种：先示范，再拆解。";
  for (const [first, expected] of [
    ["后者。", 1], ["这次选第二种。", 1], ["我不选第二种。", 0], ["后者怎么样？", 0],
    ["只这次选第二种。", 0], ["第一种。", 0], ["前者或后者。", 0],
  ] as const) {
    const data = [first, second].map((text, i) => ({ ...exchange("练琴，想学" + (i ? "三连音" : "琶音"), options, text),
      session_id: "choice-" + i }));
    const e = [{ id: "m2", q: first, cue: first }, { id: "m4", q: second, cue: second }];
    const decisions: unknown[] = [];
    const result = await reviewHistory(data, { mode: "deep", onDecision: (...d) => decisions.push(d),
      model: response({ kind: "pattern", basis: "repeat", topic: "练琴", axis: "步骤", choice, e }) });
    assert.equal(result.drafts.length, expected, first + " " + JSON.stringify(decisions));
  }
});
