import assert from "node:assert/strict";
import test from "node:test";
import { personalStatements } from "./conversation-analyzer.ts";
import {
  analyzeConversationHistoryProgrammatically, externalHistorySuggestions, reviewHistory,
  type ConversationProfileSource,
} from "./index.ts";

function chat(text: string, id = "one", age = 0): ConversationProfileSource {
  return { session_id: id, title: "", updated_at: new Date(Date.now() - age).toISOString(),
    turns: [{ role: "user", text }] };
}

async function noInterest(source: ConversationProfileSource[]) {
  const results = [analyzeConversationHistoryProgrammatically(source), externalHistorySuggestions(source)];
  for (const mode of ["hybrid", "deep"] as const) {
    results.push((await reviewHistory(source, { mode, maxBatches: 0 })).drafts);
  }
  if (source.length === 1 && source[0]!.turns.length === 1) {
    results.push(personalStatements(source[0]!.turns[0]!.text));
  }
  for (const items of results) assert.deepEqual(items.filter(item => item.category === "interest"), []);
}

test("health checks and response formatting are not evidence of interest", async () => {
  for (const text of [
    "我经常看心理医生。", "我每天看血糖。", "我每天都看血压。", "I keep reading blood pressure reports.",
    "我喜欢分点列出结论。", "我喜欢分步骤解释。", "我喜欢简短的摘要。", "I like bullet points.",
  ]) await noInterest([chat(text)]);
  await noInterest([chat("帮我找点血糖监测的资料"), chat("推荐几篇血糖监测的文章", "two")]);
  await noInterest([chat("医生让我找几篇关于认知障碍的资料"), chat("复诊前想读读认知障碍的论文", "two")]);
});

test("an isolated first-person clause cannot discard the speaker, scope or a correction", async () => {
  for (const text of [
    "同桌说，我喜欢陶艺。", "我喜欢陶艺，这是我妹妹说的。", "我喜欢木版画，我说反了。",
    "我喜欢木版画，这句话是假的。", "我喜欢旅拍，在这个活动里。", "我喜欢陶艺，在这份设计里。",
    "I love sculpture. Those were my roommate’s words.",
  ]) await noInterest([chat(text)]);
  await noInterest([{ ...chat("请翻译下面这段原文。"), turns: [
    { role: "user", text: "请翻译下面这段原文。" }, { role: "user", text: "我喜欢陶艺。" },
  ] }]);
  assert.ok(personalStatements("我喜欢看科幻小说。").some(i => i.category === "interest"));
  assert.ok(personalStatements("我喜欢看科幻小说，帮我推荐几本。").some(i => i.category === "interest"));
});

test("later disavowals veto both direct interest and prior searches", async () => {
  for (const denial of ["我已经对陶艺没有兴趣了。", "我对陶艺毫无兴趣。", "我现在不爱陶艺了。"]) {
    await noInterest([chat("我喜欢陶艺。", "one", 10000), chat(denial, "two")]);
    await noInterest([chat("推荐几本关于陶艺的书。", "one", 10000),
      chat("再找几篇陶艺的论文。", "two", 5000), chat(denial, "three")]);
  }
  await noInterest([chat("I love pottery.", "one", 10000), chat("I don't like pottery anymore.", "two")]);
});
