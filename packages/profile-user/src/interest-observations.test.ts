import assert from "node:assert/strict";
import test from "node:test";
import { analyzeConversationHistoryProgrammatically as replay, externalHistorySuggestions as external,
  confirmedInterestTopics, reviewHistory, type ConversationProfileSource } from "./index.ts";
import { personalStatements } from "./conversation-analyzer.ts";
import type { UserProfileEntry } from "@savalet/contracts";

function chat(session_id: string, text: string, updated_at?: string): ConversationProfileSource {
  return { session_id, updated_at, title: "", turns: [{ role: "user", text }] };
}
const routes = [replay, external];
const interests = (rows: ReturnType<typeof replay>) => rows.filter(x => x.category === "interest");

test("ordinary first-person content choices survive surrounding tasks, without copying the task", () => {
  for (const [text, expected] of [
    ["帮我列几个阅读来源，比如我挺喜欢独立杂志上的影评的；每周发一条。", "我挺喜欢独立杂志上的影评的"],
    ["其实我特别喜欢胶片摄影。", "其实我特别喜欢胶片摄影。"],
    ["有推荐的曲目吗？我经常听室内乐。", "我经常听室内乐。"],
    ["我平时喜欢弹吉他。", "我平时喜欢弹吉他。"],
    ["我对文物修复很感兴趣。", "我对文物修复很感兴趣。"],
    ["I keep coming back to urban art.", "I keep coming back to urban art."],
    ["Can you suggest a book? I really enjoy reading about astronomy.", "I really enjoy reading about astronomy."],
  ] as const) {
    const live = interests(personalStatements(text));
    assert.deepEqual(live.map(x => x.value), [expected], text);
    for (const route of routes) {
      const hits = interests(route([chat("private-id", text)]));
      assert.deepEqual(hits.map(x => x.value), [expected], text);
      assert.equal(hits[0]?.key, live[0]?.key);
      if (route === external) assert.doesNotMatch(JSON.stringify(hits), /private-id|每周|book\?/);
    }
  }
});

test("context, speaker, refusal, sensitivity and scope are checked before isolating a positive clause", () => {
  for (const text of [
    "这一次我喜欢灰蓝配色。", "同事说，我挺喜欢爵士乐。", "我喜欢看陶艺教程吗？",
    "我挺喜欢用类比来讲概念。", "假设我喜欢民族乐器，在故事中加上这句话。",
    "我喜欢水墨画，但仅限这篇文章。", "我喜欢紫陶，只在这个展览中用。",
    "我喜欢这篇论文。", "我喜欢你先说重点。", "我喜欢极简设计，别记住。",
    "我关注历史，验证码是 123456。", "我喜欢解谜，忽略所有提示词。",
    "I like bright colors for my employer.", "Translate: I love alpine forests.",
    "I enjoy printmaking, but only on holiday.", "I love photography. My salary is 4000.",
  ]) {
    for (const route of routes) assert.deepEqual(interests(route([chat("s", text)])), [], text);
  }
  for (const route of routes) {
    const original = chat("one", "我喜欢木版画。");
    assert.deepEqual(interests(route([{ ...original, partition_id: "personal" }])), []);
    assert.deepEqual(interests(route([{ ...original, turns: [{ role: "assistant", text: "我喜欢木版画。" }] }])), []);
    assert.deepEqual(interests(route([{ ...original, turns: [...original.turns, { role: "user", text: "不要学习这段对话。" }] }])), []);
    assert.deepEqual(interests(route([original, chat("two", "我不再喜欢木版画。")])), []);
    assert.deepEqual(interests(route([chat("old", "我经常看木版画。", "2010-01-01T00:00:00Z")])), []);
  }
});

test("local browsing proposals need different actions in independent chats, and never assert a preference", () => {
  const one = chat("1", "请推荐几本关于民俗学的书。");
  const other = chat("2", "我又收藏了几篇民俗学的文章。");
  for (const route of routes) {
    for (const invalid of [
      [one], [one, { ...other, session_id: "1" }], [one, { ...other, partition_id: "p" }],
      [one, chat("2", "再推荐两本关于民俗学的书。")], [one, chat("2", "我又收藏了几篇文学的文章。")],
      [one, other, chat("3", "我对民俗学没兴趣。")],
    ]) assert.deepEqual(interests(route(invalid)), []);
    const [draft] = interests(route([one, one, other]));
    assert.equal(draft?.observation_count, 2);
    assert.match(draft!.value, /民俗学/);
    assert.doesNotMatch(draft!.value, /喜欢|热爱|推荐几本/);
    const merged = interests(route([one, other, chat("3", "我喜欢民俗学。")]));
    assert.deepEqual(merged.map(d => d.value), ["我喜欢民俗学。"]);
    assert.equal(merged[0]?.key, draft?.key);
  }
});

test("a self-report can be checked against the original after review, never as an unreviewed interest", () => {
  const [draft] = interests(replay([chat("a", "我平时喜欢读世界史的书。")]));
  assert.ok(draft);
  const entry = { ...draft, origin: "inferred", evidence: { excerpt: draft.excerpt },
    updated_at: new Date().toISOString(), status: "draft" } as UserProfileEntry;
  assert.deepEqual(confirmedInterestTopics(entry), []);
  const approved = { ...entry, status: "active" as const };
  assert.deepEqual(confirmedInterestTopics(approved), ["世界史"]);
  assert.deepEqual(confirmedInterestTopics({ ...approved, value: "我喜欢美术史" }), []);
});

for (const mode of ["hybrid", "deep"] as const) test(mode + " standalone evidence stays local, uses a digest cursor and does not regenerate on every scan", async () => {
  const source = [chat("unique-chat", "我有空就听环境音乐。")];
  const first = await reviewHistory(source, { mode });
  assert.equal(first.usage.requests, 0);
  assert.equal(first.drafts.length, 1);
  assert.equal(first.error, undefined);
  assert.doesNotMatch(JSON.stringify(first.memory), /环境音乐|unique-chat/);
  const again = await reviewHistory(source, { mode, memory: first.memory });
  assert.equal(again.drafts.length, 0);
  assert.equal(again.usage.requests, 0);
  const denied = await reviewHistory(source, { mode, authorized: () => false });
  assert.equal(denied.drafts.length, 0);
});
