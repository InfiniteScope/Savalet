import assert from "node:assert/strict";
import test from "node:test";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { analyzeConversationHistoryProgrammatically as replay, externalHistorySuggestions as local, historyWindow,
  reviewHistory, type ConversationProfileSource } from "./index.ts";
import { reviewBatches } from "./history-window.ts";
import { reportedSpeech } from "./preference-evidence.ts";

function chat(texts: string[], id = "example"): ConversationProfileSource {
  return { session_id: id, title: "", turns: texts.map((text, i) => ({
    role: text.startsWith("@") ? "assistant" : "user",
    text: text.replace(/^@/, ""), created_at: new Date(Date.UTC(2026, 1, 1, 1, 0, i)).toISOString(),
  })) };
}
function model(...items: unknown[]) {
  return new MockLlmGateway({ replies: [{ text: JSON.stringify({ items }) }] });
}
const explicit = { kind: "explicit", basis: "habit", axis: "做法" };

test("a first-person requirement within a named activity retains the user's voice, not a third-party quotation", () => {
  for (const text of ["做小报时我的要求是文字少些，插画则要蓝色调。", "我排练合唱的时候，我的要求为先分声部练习。"]) {
    assert.equal(reportedSpeech(text), false);
    assert.deepEqual(historyWindow([chat([text])], "hybrid").rows.map(r => r.sample.user), [text]);
  }
  for (const text of [
    "做小报时客户的要求是文字少些。", "主管对我的要求是每次用蓝色。",
    "做小报时我的同事的要求是文字少些。", "做小报时我的要求是文字少些，老师的要求是只用黑色。",
    "她说：“做小报时我的要求是文字少些。”", "转述客户原话，做小报时我的要求是文字少些。",
  ]) {
    assert.equal(reportedSpeech(text), true, text);
    assert.deepEqual(historyWindow([chat([text])], "deep").rows, []);
    assert.deepEqual(local([chat([text])]), []);
  }
});

test("a possessive subject or a third-person activity is not evidence of the speaker's choice", () => {
  for (const text of ["我学姐做陶艺时习惯先揉泥。", "我的学长出差时喜欢先查天气。",
    "我同门练合唱时偏爱女声，她练独唱时习惯先开嗓。", "My mentor usually packs a map when hiking."]) {
    assert.equal(reportedSpeech(text), true, text);
    const source = [chat([text])];
    assert.deepEqual(local(source), [], text);
    assert.deepEqual(replay(source), [], text);
    assert.deepEqual(historyWindow(source, "deep").rows, [], text);
  }
  for (const text of ["我做笔记时习惯先列提纲。", "我们做笔记时习惯先列提纲。", "我给学姐做笔记时习惯先列提纲。",
    "我给我学姐做笔记时习惯先列提纲。", "When I hike, I usually pack a map.",
    "My preferred way of hiking is to carry a paper map."]) {
    assert.equal(reportedSpeech(text), false, text);
    const source = [chat([text])];
    assert.equal(local(source).length, 1, text);
    assert.deepEqual(historyWindow(source, "deep").rows.map(r => r.sample.user), [text]);
  }
  const own = "我画插画时喜欢用铅笔。";
  assert.deepEqual(local([chat(["我学姐做陶艺时习惯先揉泥，但" + own])]), local([chat([own])]));
});

test("a direct citation keeps the speaker's words when a summary could change the object or the reason", async () => {
  for (const [text, topic, choice, q, expected] of [
    ["我的清单里一般都用蓝色标签。", "清单", "用红色标签", "蓝色标签", /蓝色标签/],
    ["我看不惯开头摆一堆数据的周报。请帮我改改开头。", "周报", "不喜欢开头摆一堆数据", "", /我看不惯.*周报/],
    ["我整理 照片时，一般按日期分目录。", "整理照片", "按日期分目录", "我整理照片时, 一般按日期分目录", /日期分目录/],
    ["I compare the measurements against the drawings. Rounding dimensions makes that hard.",
      "drawings", "avoid rounding dimensions", "Rounding dimensions makes that hard.", /compare.*drawings.*makes that hard/],
    ["Can we set a standing arrangement for tutoring? Give me a hint before providing an answer.",
      "tutoring", "Give me a hint before providing an answer", "Give me a hint before providing an answer", /hint before/],
  ] as const) {
    const e = [{ id: "m1", q: q || text, ref: null }];
    const result = await reviewHistory([chat([text])], { mode: "deep", model: model({ ...explicit, topic, choice, e }) });
    assert.match(result.drafts[0]!.value, expected);
    assert.doesNotMatch(result.drafts[0]!.value, /红色|请帮我|avoid rounding/);
  }
});

test("a pattern aligns each paraphrased step and refuses reversed actions and changed attributes", async () => {
  for (const [first, second, choice, count] of [
    ["先做个完整示范，接着分步讲。", "请先演示一遍整个过程，然后分步骤说。", "先演示完整过程，再分步讲解", 1],
    ["先写日期，再给标题标红。", "先写日期，再给标题标蓝。", "先写日期，再给标题标红", 0],
    ["让我自己先试，再给我提示。", "先给我提示，然后让我试一下。", "先自己试，再给提示", 0],
  ] as const) {
    const data = [chat(["帮我练习乐理。", "@好。", first], "a"), chat(["帮我练习口语。", "@好。", second], "b")];
    const e = historyWindow(data, "deep").rows.filter(r => r.sample.prior)
      .map(({ sample }) => ({ id: sample.id, q: sample.user }));
    const result = await reviewHistory(data, { mode: "deep",
      model: model({ kind: "pattern", basis: "repeat", topic: "练习", axis: "步骤", choice, e }) });
    assert.equal(result.drafts.length, count, choice);
  }
});

test("a complete citation retains the user's own audience, outcome and limits", async () => {
  for (const [text, topic, choice, expected] of [
    ["我给客户讲成本时习惯先拿一个实际例子。", "讲成本", "实际例子", /给客户讲成本.*实际例子/],
    ["今天先标价格，平常我准备餐单会标明辣度。", "准备餐单", "标明辣度", /准备餐单.*辣度/],
    ["我修改讲义时通常先校对术语，但仅限于进阶班。", "修改讲义", "校对术语", /修改讲义.*术语.*仅限于进阶班/],
    ["我看教程的时候，太多插图反而让我抓不住要点。", "看教程", "不要放太多插图", /看教程.*太多插图.*抓不住要点/],
    ["When I revise articles, I like a summary, but only for technical pieces.",
      "revise articles", "a summary", /revise articles.*summary.*only for technical pieces/],
  ] as const) {
    for (const mode of ["local", "hybrid", "deep"] as const) {
      const gateway = model({ ...explicit, topic, choice, e: [{ id: "m1", q: text }] });
      const result = await reviewHistory([chat([text])], { mode, model: gateway });
      assert.equal(result.drafts.length, 1, mode + " " + text);
      assert.match(result.drafts[0]!.value, expected);
      assert.doesNotMatch(result.drafts[0]!.value, /价格|今天|不要放/);
      if (mode === "local") assert.equal(gateway.callCount, 0);
    }
  }
});

test("a model label or cue cannot make a deliberate trial or a proxy request permanent", async () => {
  for (const [text, cue, topic, choice] of [
    ["我请表弟挑键盘时每次都选静音轴。", "每次", "挑键盘", "选静音轴"],
    ["主管的意见是，以后挑键盘一律选静音轴。", "以后", "挑键盘", "选静音轴"],
    ["我打算明晚挑键盘时选静音轴。", "我打算", "挑键盘", "选静音轴"],
    ["I chose a quiet room for my visit last night.", "I chose", "room booking", "quiet room"],
    ["I need our team to always write short answers.", "always", "team replies", "short answers"],
  ] as const) {
    for (const mode of ["local", "hybrid", "deep"] as const) {
      const gateway = model({ ...explicit, topic, choice, e: [{ id: "m1", q: text, cue }] });
      const result = await reviewHistory([chat([text])], { mode, model: gateway });
      assert.deepEqual(result.drafts, [], mode + " " + text);
    }
  }
});

test("one thought across adjacent user messages has one vote and separate, verifiable quotes", async () => {
  const parts = ["我整理书单时", "习惯", "先标书名", "再写译者"];
  const data = [chat(parts)];
  const source = structuredClone(data);
  const entry = { ...explicit, topic: "整理书单", choice: "先标书名，再写译者" };
  const e = parts.map((q, i) => ({ id: "m" + (i + 1), q }));
  const cursor = historyWindow(data, "hybrid");
  assert.deepEqual(cursor.rows.map(r => r.sample.user), parts);
  for (const mode of ["local", "hybrid", "deep"] as const) {
    const gateway = model({ ...entry, e });
    const first = await reviewHistory(data, { mode, model: gateway });
    assert.equal(first.drafts.length, 1);
    assert.match(first.drafts[0]!.value, /整理书单.*书名.*译者/);
    assert.equal(first.drafts[0]!.observation_count, 1);
    assert.equal(gateway.callCount, mode === "deep" ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(first.memory), /书单|书名|译者|example/);
    if (mode !== "local") {
      const next = await reviewHistory(data, { mode, memory: first.memory, model: gateway });
      assert.deepEqual(next.drafts, []);
      assert.equal(next.usage.requests, 0);
    }
  }
  for (const bad of [{ e: e.slice(1) }, { e: [{ id: "m1", q: parts.join("") }] },
    { e, choice: "先写译者，再标书名" }, { e, topic: "准备餐单" }]) {
    const result = await reviewHistory(data, { mode: "deep", model: model({ ...entry, ...bad }) });
    assert.deepEqual(result.drafts, []);
    assert.deepEqual(result.memory.observations, []);
  }
  assert.deepEqual(data, source);
});

test("an ordered habit can include a check, but not a later event or a new activity", () => {
  const start = "我查天气时喜欢先看湿度";
  for (const later of ["然后这边下雨了。", "然后我选衣服时喜欢绿色。"]) {
    const rows = [chat([start, later])];
    assert.deepEqual(local(rows).map(d => d.value), ["查天气时，先看湿度。"]);
    assert.ok(historyWindow(rows, "hybrid").rows.every(row => !row.fragment));
  }
  for (const step of ["然后再看体感温度", "然后确认雨停了", "然后看是否下雨了"]) {
    const rows = [chat([start, step])];
    assert.ok(local(rows).some(d => d.value.includes("湿度") && d.value.includes(step)));
    assert.deepEqual(historyWindow(rows, "hybrid").rows[0]?.fragment?.parts, [start, step]);
  }
});

test("fragment binding stops at missing times, interruptions, unsafe turns and single-use instructions", () => {
  const parts = ["我整理书单时", "习惯", "先标书名"];
  const gap = chat(parts);
  gap.turns[1]!.created_at = "2026-02-01T01:00:16Z";
  const missing = chat(parts);
  delete missing.turns[1]!.created_at;
  for (const sample of [gap, missing, chat(["我整理书单时", "@习惯", "先标书名"]),
    chat(["我整理书单时", "验证码 123456", "习惯", "先标书名"]),
    chat(["我整理书单时", "这次先标书名"]), chat(["我整理书单时", "习惯", "先标书名", "别记录这些偏好"])]) {
    assert.deepEqual(local([sample]), []);
    assert.ok(historyWindow([sample], "deep").rows.every(row => !row.fragment));
  }
  assert.deepEqual(local([chat(parts.slice(0, 1), "a"), chat(parts.slice(1), "b")]), []);
});

test("splitting an object, speaker or condition keeps the same scope, choice and one vote", async () => {
  for (const [parts, topic, choice, expected] of [
    [["我", "对账时", "通常按照日期核对"], "对账", "按照日期核对", /对账.*日期核对/],
    [["我挑洗衣机", "更看重噪音"], "挑洗衣机", "看重噪音", /挑洗衣机.*噪音/],
    [["我登山", "通常带", "两根手杖"], "登山", "带两根手杖", /登山.*两根手杖/],
    [["When I", "prepare lectures,", "I usually start", "with questions."], "prepare lectures",
      "start with questions", /prepare lectures.*start with questions/],
    [["When sorting paper", "I prefer a binder", "but only for large stacks."], "sorting paper",
      "use a binder", /sorting paper.*binder.*only for large stacks/],
  ] as const) {
    const source = chat([...parts]);
    for (const mode of ["local", "deep", "hybrid"] as const) {
      const e = historyWindow([source], "deep").rows.map(({ sample }) => ({ id: sample.id, q: sample.user }));
      const gateway = model({ ...explicit, topic, choice, e });
      const result = await reviewHistory([source], { mode, model: gateway });
      assert.equal(result.drafts.length, 1, parts.join("/"));
      assert.match(result.drafts[0]!.value, expected);
      assert.equal(result.drafts[0]!.observation_count, 1);
      assert.equal(gateway.callCount, mode === "deep" ? 1 : 0);
    }
  }
});

test("a burst can contain different activities, but a new assignment never finishes an old preference", () => {
  const source = chat(["我订车票时", "习惯选过道", "我整理资料时", "习惯先看日期", "再帮我查一下电影"]);
  const values = local([source]).map(d => d.value);
  assert.equal(values.length, 2);
  assert.match(values.join(" "), /订车票.*选过道/);
  assert.match(values.join(" "), /整理资料.*先看日期/);
  assert.doesNotMatch(values.join(" "), /电影|帮我/);
  const contexts = historyWindow([chat(["I prefer blue labels", "write a new essay"])], "deep");
  assert.ok(contexts.rows.every(r => !r.fragment));
});

test("fragment privacy checks run before sampling and do not depend on timestamps", async () => {
  for (const parts of [
    ["我看论文时", "习惯先读摘要", "不要", "把这些消息", "加入画像"],
    ["I prefer blue labels.", "Do not use", "this chat", "to learn my preferences."],
    ["验", "证码", "4930"], ["身份证", "123", "456"],
    ["My friend says", "I usually use caps", "when typing."],
  ]) {
    const source = chat(parts);
    for (const turn of source.turns) delete turn.created_at;
    for (const mode of ["local", "deep", "hybrid"] as const) {
      const gateway = model();
      const result = await reviewHistory([source], { mode, model: gateway });
      assert.deepEqual(result.drafts, [], parts.join("/"));
      assert.equal(gateway.callCount, 0, parts.join("/"));
    }
  }
});

test("a batch limit cannot cut a declaration into separate reviews", () => {
  const samples = Array.from({ length: 19 }, (_, i) => chat(["物种编号" + i + "有什么含义？"], "s" + i));
  const parts = ["我整理书单时", "习惯", "先标书名", "再写译者"];
  const { rows } = historyWindow([...samples, chat(parts)], "deep");
  const { batches, pending } = reviewBatches(rows, new Set(), 2);
  assert.equal(pending, 0);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches.find(batch => batch.some(row => row.fragment))?.filter(r => r.fragment)
    .map(r => r.sample.user), parts);
});

test("two independent requests can share an ordered procedure, but each must support every step", async () => {
  const run = (topic: string, choice: string, a: string, b: string, c: string, d: string) => {
    const sessions = [chat([a, "@好", b], "a"), chat([c, "@好", d], "b")];
    const e = [{ id: "m3", q: b }, { id: "m4", q: d }];
    return reviewHistory(sessions, { mode: "deep", model: model({ kind: "pattern", basis: "repeat",
      axis: "步骤", topic, choice, e }) });
  };
  const yes = await run("学拼读", "先让我猜，再给提示", "学拼读，先让我猜", "再给提示", "学拼读时先让我猜", "然后再给我一个提示");
  assert.equal(yes.drafts[0]?.observation_count, 2);
  for (const result of [
    await run("学拼读", "先让我猜，再给提示", "学拼读，先让我猜", "再给提示", "学拼读时先让我猜", "然后给答案"),
    await run("整理目录", "按名称排序", "帮我整理目录", "按名称排序", "帮我整理另一份目录", "按月份排序"),
    await run("做表格", "用蓝色背景，标题加粗", "做表格", "用蓝色背景，标题加粗", "做别的表格", "用蓝色背景"),
  ]) {
    assert.deepEqual(result.drafts, []);
    assert.deepEqual(result.memory.observations, []);
  }
});
