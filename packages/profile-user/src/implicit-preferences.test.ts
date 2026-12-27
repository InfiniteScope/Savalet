import assert from "node:assert/strict";
import test from "node:test";
import { analyzeConversationHistoryProgrammatically as replay } from "./conversation-analyzer.ts";
import { externalHistorySuggestions as local } from "./external-history.ts";
import { draftEvidence } from "./history-evidence.ts";
import { reviewHistory } from "./history-review.ts";
import type { ConversationProfileSource } from "./index.ts";

function chat(...messages: string[]): ConversationProfileSource {
  return { session_id: "synthetic", title: "hidden title", turns: messages.map((text, i) => ({
    role: "user", text, created_at: new Date(Date.UTC(2026, 3, 1, 8, 0, i * 5)).toISOString(),
  })) };
}

test("local effects retain a personal outcome without inventing an instruction or an opposite", async () => {
  for (const [line, activity] of [
    ["听报告时，只有小标题我才能看清脉络。", "听报告"],
    ["我复习诗词时，自己默写总能记得更牢。", "复习诗词"],
    ["读长段落时，连续的括号总让我抓不住重点。", "读长段落"],
    ["有标记的插图让我更容易找到位置。", "插图"],
    ["I find it hard to follow a recipe without pictures.", "follow a recipe"],
    ["Recorded lectures make it easier for me to review equations.", "review equations"],
  ] as const) {
    const data = [chat(line)];
    const reviewed = await reviewHistory(data, { mode: "local" });
    assert.equal(reviewed.usage.requests, 0);
    assert.ok(draftEvidence(reviewed.drafts[0]!));
    for (const drafts of [reviewed.drafts, replay(data)]) {
      assert.deepEqual(drafts.map(x => [x.label, x.value]), [[activity, line]], line);
      assert.match(drafts[0]!.excerpt, /推测/);
      assert.doesNotMatch(JSON.stringify(drafts), /hidden title/);
    }
  }
});

test("criteria retain both sides and admit an explicit user correction after a reply", () => {
  for (const line of [
    "我挑窗帘时，隔音排在颜色前面。", "挑自行车时，对我来说舒适比速度重要。",
    "For shoes, comfort matters more to me than color.",
    "For notebooks, I’d rather have blank pages than ruled ones.",
    "I put speed ahead of comfort when choosing trains.",
  ]) {
    const input = chat("能帮我比较一下吗？", line);
    input.turns.splice(1, 0, { role: "assistant", text: "我建议你总是选择便宜的那款。" });
    for (const learn of [local, replay]) {
      assert.deepEqual(learn([input]).map(x => x.value), [line], line);
      assert.deepEqual(learn([chat(line, "刚才那条偏好我撤回。")]), [], line);
      assert.deepEqual(learn([{ ...chat(line), partition_id: "isolated" }]), []);
    }
  }
});

test("missing a detail, feeling tired, a single event or a quotation is not a personal method", () => {
  for (const source of [
    ["我学乐理时总记不住谱号。"], ["这句话让我更容易理解。"], ["我读小说时，今天有插图才更容易理解。"],
    ["读说明书时，图示让学生更容易看清步骤。"], ["我可能更喜欢把价格排在颜色前面。"],
    ["When I review notes, I feel exhausted before lunch."], ["I lost my backpack when I stopped at the station."],
    ["Please translate this:", "For flights, comfort matters more to me than speed."],
    ["请帮我翻译一句。", "I find it easier to learn by singing."],
    ["我复习诗词时，自己默写总能记得更牢。", "只是这次，别当成习惯。"],
  ]) for (const learn of [local, replay]) assert.deepEqual(learn([chat(...source)]), [], source.join(" / "));
});

test("a marker between the task and method binds only the speaker's recurring choice", () => {
  for (const [line, value] of [
    ["画油画我一贯先用铅笔打稿。", "画油画我一贯先用铅笔打稿。"],
    ["我裁衣前总把粉笔放进围裙口袋。", "我裁衣前总把粉笔放进围裙口袋。"],
    ["我弹琴向来先把曲谱读一遍，然后把节奏拍出来，这样能记得更牢。", "我弹琴向来先把曲谱读一遍，然后把节奏拍出来。"],
    ["我平时做甜品都用蔗糖，这一回换成蜂蜜。", "我平时做甜品都用蔗糖。"],
    ["My review notes usually begin with a one-line summary.", "My review notes usually begin with a one-line summary."],
  ] as const) {
    assert.deepEqual(local([chat(line)]).map(x => x.value), [value], line);
    assert.deepEqual(local([chat(line, "刚才那条偏好我撤回。")]), [], line);
    assert.deepEqual(local([chat(line)], "review-fallback"), [], line);
    assert.deepEqual(replay([chat(line)]), [], line);
  }
  const two = chat("我做晚餐时习惯先煮饭。我看画展也一直尽量避开人群。");
  assert.deepEqual(local([two]).map(x => x.value), ["做晚餐时，习惯先煮饭。", "我看画展也一直尽量避开人群。"]);
});

test("local frequency parsing keeps an open burst out of drafts and never substitutes for hybrid review", async () => {
  const statement = "画油画我一贯先用铅笔打稿。";
  const later = chat(statement, "只限画人物，静物不照这个来。");
  later.turns.splice(1, 0, { role: "assistant", text: "明白了。" });
  assert.deepEqual(local([later]), []);
  assert.deepEqual(local([chat("说说我的绘画过程。", statement, "颜料也提前调好。", "这下不用追问了。")]), []);
  assert.deepEqual(local([chat("只讨论入门阶段。", statement)]), []);
  const reviewed = await reviewHistory([chat(statement)], { mode: "hybrid", model: {
    async generate() {
      return { text: JSON.stringify({ rules: [] }), usage: { model_calls: 1, model_tier: "fast",
        input_tokens: 1, output_tokens: 1, cached_tokens: 0, latency_ms: 1 } };
    },
  } });
  assert.equal(reviewed.usage.requests, 1);
  assert.deepEqual(reviewed.drafts, []);
});

test("neither repeated mistakes nor incomplete, attributed or qualified methods become defaults", () => {
  for (const line of [
    "我对着列表总是记不住词义。", "我写报告总是把数字写反。", "我出门总会把钥匙忘家里。",
    "我不是每次写字都用钢笔，今天就不用。", "我组员画画一贯先打草稿。", "我表叔改稿一向先排版。",
    "第三条，我一直是先把题读完再做。", "我画画向来先打草稿。只在画肖像时如此。",
    "My drafts usually begin with an outline. Only when the text is short.",
    "My drafts usually begin with an outline. The only exception is fiction.",
    "My classes always begin at noon.",
  ]) for (const learn of [local, replay]) assert.deepEqual(learn([chat(line)]), [], line);
});

test("an optional format needs distinct inputs in independent chats and survives no veto", () => {
  for (const [first, next, duplicate, contrary, withdraw, pattern, excluded] of [
    ["Compare these paints using a table.", "Please compare the brushes using a table.",
      "Please compare the paints using a table!", "Do not use a table to compare items.",
      "I withdraw the comparison preference.", /compare.*use a table/, /paints|brushes/],
    ["整理三月账单，按类别分组。", "请整理五月账单，按类别分组。",
      "请整理三月账单，按类别分组！", "以后整理账单不要按类别分组。", "我收回整理账单的偏好。",
      /整理账单时.*按类别分组/, /三月|五月/],
  ] as const) for (const learn of [local, replay]) {
    const separate = (...lines: string[]) => learn(lines.map((s, index) => ({
      ...chat(s), session_id: "s" + index, turns: [{ role: "user", text: s, created_at: new Date(Date.UTC(2026, 3, index + 1)).toISOString() }],
    })));
    const drafts = separate(first, next);
    assert.equal(drafts.length, 1);
    assert.match(drafts[0]!.value, pattern);
    assert.doesNotMatch(drafts[0]!.value, excluded);
    assert.equal(drafts[0]!.observation_count, 2);
    assert.deepEqual(learn([chat(first, next)]), []);
    assert.deepEqual(separate(first, duplicate), []);
    assert.deepEqual(separate(first, next, contrary), []);
    assert.deepEqual(separate(first, next, withdraw), []);
  }
});
