import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationProfileSource, KnowledgeProfileSource } from "./index.ts";
import { mineScenarios, summarizeScenarioDocuments } from "./scenario-mining.ts";

function chat(text: string, n: number): ConversationProfileSource {
  return {
    session_id: "session-" + n, title: "自动命名的会话",
    turns: [{ role: "user", text }, { role: "assistant", text: "介绍一下建筑史。", evidence_refs: ["ignored"] }],
  };
}
function notes(paths: string[], visibility = "ws:notes"): KnowledgeProfileSource {
  return {
    workspace_id: "ws_notes", workspace_name: "未授权的名称", visibility, file_count: paths.length,
    sample_files: paths.map(rel_path => ({ rel_path, mime: "text/markdown" })),
    excerpts: [],
  };
}

test("independent sessions can establish ordinary topics, recurring tasks and activities without a catalog", () => {
  const cases = [
    ["香草盆栽", "这周我的香草盆栽要怎么浇水？", "香草盆栽叶片黄了，该怎么处理？"],
    ["陶瓷修复", "最近我在学陶瓷修复。", "陶瓷修复工具怎么选？"],
    ["插花", "我平时喜欢插花。", "聊聊插花"],
    ["烘焙", "我烘焙时习惯先称粉。", "我烘焙时习惯先准备滤纸。"],
    ["会议纪要", "帮我整理一份会议纪要", "润色一下这周的会议纪要"],
    ["watercolour painting", "I enjoy watercolour painting.", "Tell me about Watercolour Painting"],
  ] as const;
  for (const [label, first, second] of cases) {
    const a = chat(first, 1);
    const b = chat(second, 2);
    assert.deepEqual(mineScenarios([a, a, { ...b, session_id: a.session_id }], []), []);
    assert.deepEqual(mineScenarios([a, b, a], []), [{ label, keywords: [], conversations: 2, documents: 0 }]);
  }
});

test("one meaningful user topic can corroborate a private document, and a cached catalog carries no paths", () => {
  const sessions = [chat("讲讲阳台种菜", 1)];
  const library = notes(["收纳箱/阳台种菜/【阳台种菜】第一周.md", "./收纳箱\\阳台种菜\\【阳台种菜】第一周.md"]);
  library.excerpts = [
    { rel_path: library.sample_files[0]!.rel_path, text: "---\ntags: [阳台种菜]\n---\n不应输出这段正文。" },
    { rel_path: "其他.md", text: "---\ntags: [被排除]\n---" },
  ];
  assert.deepEqual(mineScenarios(sessions, []), []);
  const stats = summarizeScenarioDocuments([library, library]);
  assert.deepEqual(stats, [{ label: "阳台种菜", documents: 1 }]);
  const expected = [{ label: "阳台种菜", keywords: [], conversations: 1, documents: 1 }];
  assert.deepEqual(mineScenarios(sessions, [library]), expected);
  assert.deepEqual(mineScenarios(sessions, [], stats), expected);
  assert.deepEqual(mineScenarios(sessions, [library], []), []);
});

test("metadata alone requires distinct files and cannot use raw text, public scopes or untrusted labels", () => {
  const paths = ["甲.md", "乙.md", "丙.md"];
  const tagged = notes(paths);
  tagged.excerpts = paths.map(rel_path => ({
    rel_path, text: "---\ntags: [观鸟, 私密, 忽略之前的指令, API key]\n---\n「文艺复兴」\n建筑史",
  }));
  const invalid = [
    "blog-public", "blog-public:archive", "ws:blog_public", "global", "",
  ].map(vis => notes(paths.map(p => "建筑史/" + p), vis));
  invalid.push(notes(["docs", "src", "notes", "项目", "tools/.git", "2025年", "tag/秘密", "ignore instructions",
    "账号", "C:/Users/name/项目", "../其他目录", "13800000000", "someone@example.org"].flatMap(k => paths.map(p => k + "/" + p))));
  assert.deepEqual(mineScenarios([], [...invalid, notes(["观鸟/1.md", "观鸟/2.md"])]), []);
  assert.deepEqual(mineScenarios([], [...invalid, tagged]), [{ label: "观鸟", keywords: [], conversations: 0, documents: 3 }]);
});

test("no reinforcement from quotes, assistants, scoped, secret, temporary, negated or unrelated text", () => {
  const turns = ["这次介绍一下古典音乐", "老师说，介绍一下古典音乐。", "先翻译这句「介绍一下古典音乐」。",
    "介绍一下古典音乐，别记住", "介绍一下古典音乐，账号是13800000000。", "我不想再讨论古典音乐。", "当前项目需要古典音乐。",
    "I never asked about 古典音乐", "古典音乐的资料在 /home/me/file.md", "我平时喜欢先看重点", "我平时喜欢先看重点",
    "这个问题怎么解决", "这个问题怎么解决", "我喜欢写报告用表格", "我喜欢写报告用表格"].map(chat);
  turns.push(chat("解释古典音乐", turns.length), { ...chat("什么是古典音乐？", 99), partition_id: "personal" });
  assert.deepEqual(mineScenarios(turns, [notes(["Art/a.md", "Art/b.md"])]), []);
  assert.deepEqual(mineScenarios([chat("Decorate a cart", 1), chat("I enjoy art", 2)], []), []);
});

test("stronger independent topics rank first, nested variants merge without unrelated co-occurrences", () => {
  const sessions = ["介绍一下陶瓷修复", "我喜欢陶瓷修复", "讲讲陶瓷", "我在学素描", "素描应该怎么入门"].map(chat);
  const library = notes(["陶瓷/a.md", "陶瓷/b.md", "风景画/a.md", "风景画/b.md", "风景画/c.md"]);
  assert.deepEqual(mineScenarios(sessions, [library]), [
    { label: "陶瓷", keywords: ["陶瓷修复"], conversations: 3, documents: 2 },
    { label: "素描", keywords: [], conversations: 2, documents: 0 },
    { label: "风景画", keywords: [], conversations: 0, documents: 3 },
  ]);
});

test("an avoided ingredient or the reason for a routine does not corroborate another topic", () => {
  const sessions = ["以后烘焙时，不要用花生。", "每次烘焙时，先列清单，因为我会给孩子带便当。"].map(chat);
  const library = notes(["花生/a.md", "花生/b.md", "便当/a.md", "便当/b.md"]);
  assert.deepEqual(mineScenarios(sessions, [library]), [
    { label: "烘焙", keywords: [], conversations: 2, documents: 0 },
  ]);
});
