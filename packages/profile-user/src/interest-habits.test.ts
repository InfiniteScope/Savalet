import assert from "node:assert/strict";
import test from "node:test";
import { declaredInterests } from "./interest-observations.ts";
import { interestKey, parseInterestStatement } from "./interests.ts";
import { analyzeConversationHistoryProgrammatically } from "./conversation-analyzer.ts";
import { externalHistorySuggestions } from "./external-history.ts";

const samples = [
  ["我每天花半小时练习古典吉他", "古典吉他"],
  ["我在小提琴上花了不少时间。", "小提琴"],
  ["我的书架上几乎都是关于海洋科学的书", "海洋科学"],
  ["我最近收藏了好几篇关于潮间带的论文", "潮间带"],
  ["每次刷到野外采集的短视频，我都会点开看", "野外采集"],
  ["近半年来我睡前总在读关于玉器的资料", "玉器"],
  ["我最近发现自己经常研读地质学的文章", "地质学"],
  ["睡前总爱看潮汐摄影的文章", "潮汐摄影"],
  ["我每天晚上都看三维几何的教程", "三维几何"],
  ["我一直都在练习几何学", "几何学"],
  ["I've been reading a lot of articles about atmospheric optics lately.", "atmospheric optics"],
  ["I keep bookmarking essays on cosmology.", "cosmology"],
  ["Every weekend, I watch lectures on early music.", "early music"],
  ["I spend an hour a day practicing guitar.", "guitar"],
  ["I’m a big fan of modern opera.", "modern opera"],
  ["Most of my bookmarks are articles about city planning.", "city planning"],
] as const;

test("self-directed engagement keeps the whole witness and a recent topic in both history paths", () => {
  for (const [text, topic] of samples) {
    const history = [{ title: "", session_id: "one", turns: [{ role: "user" as const, text }] }];
    for (const result of [declaredInterests(text), analyzeConversationHistoryProgrammatically(history),
      externalHistorySuggestions(history)]) {
      const interests = result.filter(item => item.category === "interest");
      assert.equal(interests.length, 1, text);
      assert.equal(interests[0]?.key, interestKey(topic, true), text);
      assert.equal(interests[0]?.value, text);
    }
    // A report of an activity is not a direct command to set a preference.
    assert.equal(parseInterestStatement(text), null);
  }
});

test("habitual interests and workflow order stay separate even with reordered subjects", () => {
  for (const [text, topic] of [
    ["这一箱铜版画都是我这半年收集的。", "铜版画"],
    ["我这几个月的订阅大部分都是关于湖泊生态的节目。", "湖泊生态"],
    ["每次复习我都先看目录。", null],
    ["我每天看急诊通知。", null],
    ["我不想记录我的收藏。", null],
  ] as const) {
    const result = declaredInterests(text);
    assert.deepEqual(result.map(d => d.key), topic ? [interestKey(topic, true)] : [], text);
  }
});

test("an independently supported duration stays attached to the personal activity", () => {
  for (const text of ["我最近在练习平面素描，已经坚持半年了。", "我在学习木工，断断续续两年了。"]) {
    const [item] = declaredInterests(text);
    assert.equal(item?.value, text);
    assert.equal(item?.excerpt, text);
  }
  for (const text of ["我在练习平面素描，这是旁白。", "我在学习木工，老师要求的。", "我每天练习木工，是我弟弟说的。"]) {
    assert.deepEqual(declaredInterests(text), []);
  }
});

test("a single command, assignment, status check, quote or opt-out cannot be turned into a hobby", () => {
  for (const text of [
    "每周看三篇关于咖啡烘焙的文章", "能帮我找几篇关于民谣的论文吗？", "我上周读了一本关于耕作的书。",
    "周末提醒我练习声乐", "他睡前总爱看青铜器的文章。", "朋友的书架上几乎都是天文物理课本。",
    "我一直在追项目进度", "我习惯在阅读时先看目录", "我一直看着爷爷做木工", "我在海洋学上花了很多时间，只是为了考试。",
    "翻译：我每天花半小时练习码表。", "我每天练习乐器，请不要记住这一点。", "我一直在听家人的病情。",
    "I spent last night reading about landscaping.", "I have been reading the latest news for work.",
    "I've been reading about glaciers but only for an assignment.", "My friend told me I'm into poetry.",
    "I keep reading release notes to fix bugs.", "I keep watching ballet. Do not remember this.",
    "I keep saving papers about ceramics. My password is sensitive.", "'I keep reading about astronomy.'",
  ]) assert.deepEqual(declaredInterests(text), [], text);
});

test("implicit interest does not outlive its evidence or expand into partitioned material", () => {
  const text = "I spend hours practicing glass blowing.";
  for (const source of [
    { updated_at: new Date(Date.now() - 32 * 86_400_000).toISOString() },
    { partition_id: "restricted" },
  ]) {
    const history = [{ session_id: "one", title: "", turns: [{ role: "user" as const, text }], ...source }];
    for (const analyze of [analyzeConversationHistoryProgrammatically, externalHistorySuggestions])
      assert.ok(!analyze(history).some(x => x.category === "interest"));
  }
});
