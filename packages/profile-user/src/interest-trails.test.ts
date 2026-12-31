import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeConversationHistoryProgrammatically as replay, externalHistorySuggestions as external,
  reviewHistory, type ConversationProfileSource,
} from "./index.ts";

function chats(...requests: string[]): ConversationProfileSource[] {
  return requests.map((text, i) => ({ session_id: "dialogue-" + i, title: "", turns: [{ role: "user", text }] }));
}
const trails = (items: ReturnType<typeof replay>) => items.filter(x => x.category === "interest" && x.label === "反复探索");

test("different requests for the same subject can overlap without matching the full phrase", async () => {
  for (const [topic, a, b] of [
    ["动态规划", "我想深入学习动态规划，哪里有合适的资源", "帮忙整理一下适合新手入门的动态规划教程"],
    ["微距摄影", "微距摄影方面的资料我已经收藏过了，想找来几份新的", "给我推荐讲微距摄影的博客"],
    ["地下排水", "我还想看点城市地下排水系统的图", "帮我再找点地下排水的资料"],
    ["natural illumination", "Recommend a video guide to natural illumination", "Find research papers on the principles of natural illumination."],
  ] as const) {
    const source = chats(a, b);
    const local = await reviewHistory(source, { mode: "hybrid" });
    for (const items of [replay(source), external(source), local.drafts]) {
      const hits = trails(items);
      assert.equal(hits.length, 1, topic);
      assert.ok(hits[0]!.value.includes("「" + topic + "」"), hits[0]!.value);
      assert.equal(hits[0]!.observation_count, 2);
      assert.doesNotMatch(hits[0]!.value, /喜欢|热爱/);
    }
    assert.doesNotMatch(JSON.stringify(trails(external(source))), /dialogue-|入门|找点|research papers/);
  }
});

test("unprompted questions need additional independent evidence, including after deduplication", () => {
  const [a, b, c] = chats("什么是细胞自噬？", "解释细胞自噬和溶酶体的关系", "细胞自噬为什么重要？");
  for (const route of [replay, external]) {
    for (const other of [
      { ...c!, session_id: a!.session_id }, { ...c!, partition_id: "study" }, { ...a!, session_id: "echo" },
      { ...c!, updated_at: "2010-01-01T00:00:00Z" },
      { ...c!, turns: [{ role: "assistant" as const, text: c!.turns[0]!.text }] },
      { ...c!, turns: [...c!.turns, { role: "user" as const, text: "别记录我的兴趣。" }] },
    ]) assert.deepEqual(trails(route([a!, b!, other])), []);
    const hits = trails(route([a!, b!, c!]));
    assert.equal(hits.length, 1);
    assert.match(hits[0]!.value, /「细胞自噬」/);
    assert.equal(hits[0]!.observation_count, 3);
  }
});

test("incidental overlap in audience, format, quantities or assignments is not a subject", () => {
  for (const prompts of [
    ["推荐一些适合初学者的深空摄影教程", "有没有适合初学者的冰雕制作视频"],
    ["给我找点机器学习方面的论文", "再推荐几篇机器视觉的博客"],
    ["帮客户推荐铁路运输小册子", "我同事想学铁路运输"],
    ["怎样做一个好看的演示文稿？", "如何设计好看的落地页？", "可以给我推荐一份好看的广告吗"],
    ["用100字以内讲讲围棋", "用200字以内解释岩画", "用50字以内介绍水彩"],
    ["想看竹编工具的介绍", "“麻烦推荐几篇有关竹编的教程”"],
    ["我在查瓷器鉴别资料", "推荐瓷器鉴别的教程，验证码是 653188"],
  ]) for (const route of [replay, external]) assert.deepEqual(trails(route(chats(...prompts))), [], prompts[0]);
});
