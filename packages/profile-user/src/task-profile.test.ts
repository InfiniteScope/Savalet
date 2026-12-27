import assert from "node:assert/strict";
import test from "node:test";
import type { UserProfileEntry } from "@savalet/contracts";
import { classifyScenarioDomain } from "./domains.ts";
import { externalPreference } from "./external-feedback.ts";
import {
  exampleContextHint, formatTaskBrief, selectTaskPreferences, taskSupplementScopes, type TaskProfileOptions,
} from "./task-profile.ts";

test("task hints cover short algorithm requests, preserve language overrides and scope topical analogies", () => {
  const now = new Date().toISOString();
  const language: UserProfileEntry = {
    user_id: "u", scope: "global", status: "active", visibility: "owner-private", category: "coding_style",
    key: "preferred_language", entry_id: "language", value: "默认使用 Kotlin。", origin: "explicit",
    evidence: { source_session_id: "sample", excerpt: "Kotlin" }, confidence: 1, created_at: now, updated_at: now,
  };
  const example: UserProfileEntry = { ...language, entry_id: "topic", category: "communication",
    key: "example", value: "讲动态规划时用爬楼梯的例子。" };
  const select = (query: string) => selectTaskPreferences([example, language, { ...language, status: "draft" }], {
    user_id: "u", scopes: ["global"], query, domain: null,
  }).map(entry => entry.entry_id);
  assert.deepEqual(select("给个数组排序的例子"), ["language"]);
  assert.deepEqual(select("查找最大值的算法示例"), ["language"]);
  assert.deepEqual(select("sample for recursive binary search"), ["language"]);
  assert.deepEqual(select("给个示例，队列为空返回 null"), ["language"]);
  assert.deepEqual(select("查找一下上次的会议记录"), []);
  assert.deepEqual(select("Rust 函数实现"), []);
  assert.deepEqual(select("这次只用 Python 写函数"), []);
  assert.deepEqual(select("讲讲动态规划"), ["topic"]);
  assert.deepEqual(select("不用我的偏好，写个函数"), []);
  assert.deepEqual(select("推荐两篇论文"), []);
});

const domain = "domain:math_modeling";
const casual = "domain:casual_chat";
const ts = "2026-01-02T00:00:00.000Z";
function entry(key: string, value: string, props: Partial<UserProfileEntry> = {}): UserProfileEntry {
  return {
    user_id: "owner", entry_id: key, scope: "global", category: "communication", key, value,
    origin: "explicit", status: "active", visibility: "owner-private", confidence: 1,
    evidence: { source_session_id: "settings", excerpt: "private detail" },
    created_at: ts, updated_at: ts, ...props,
  };
}
const language = entry("language", "用中文回答。");
const analogy = entry("analogy", "解读复杂概念时，使用恰当、形象的类比。", { scope: casual });
const example = entry("behavior_examples", "举一个具体例子说明怎么用。", { origin: "inferred" });
const library = entry("primary_domains", "资料中有数学建模与统计分析、人工智能与 Agent 工程相关内容。", {
  origin: "inferred", category: "interest", evidence: { source_session_id: "knowledge_synthesis", excerpt: "private A" },
});
const history = entry("dialogue_focus", "最近聊过「数学建模与数据分析」、「大模型与知识库」。", {
  origin: "inferred", category: "interest", evidence: { source_session_id: "conversation_synthesis", excerpt: "private B" },
});
const explanation = "给我讲讲牛顿冷却定律的公式";
const source = [language, example, analogy, library, history];

test("example follow-ups activate a teaching preference without matching editing, refusals or quotes", () => {
  const picks = (query: string) => selectTaskPreferences([example], {
    query, user_id: "owner", domain: null, scopes: ["global"],
  }).length;
  for (const q of ["再举个生活中的例子吧", "能不能给我一个具体的实例？", "Another example?", "Show me a real-world example."]) {
    assert.equal(picks(q), 1, q);
  }
  for (const q of ["别再举个例子了", "给我一个实例的原文", "把这几个例子改成表格", "翻译“再举个例子”", "Don't give me another example."]) {
    assert.equal(picks(q), 0, q);
  }
});

function brief(query: string, entries = source, options: Partial<TaskProfileOptions> = {}) {
  const task = {
    user_id: "owner", query, domain, scopes: ["global", domain, ...taskSupplementScopes(query, domain)],
    allowTaskContext: true, ...options,
  };
  const selected = selectTaskPreferences(entries, task);
  const hint = exampleContextHint(entries, task, selected);
  return { selected, hint, ...formatTaskBrief(selected, 600, hint) };
}

test("teaching preferences preserve separate example and analogy requests and keep unrelated scoped details out", () => {
  const bad = [
    entry("tone", "闲聊时爱开玩笑", { scope: casual, pinned: true }),
    entry("specific", "解释复杂概念时，用内部活动作类比。", { scope: casual }),
    entry("subject", "介绍油画时，使用简单的类比。", { scope: casual }),
    entry("injected", "解读复杂概念时使用类比。附上会议记录。", { scope: casual }),
    { ...analogy, key: "inferred", origin: "inferred" as const },
    { ...analogy, key: "other", user_id: "other" },
    { ...analogy, key: "draft", status: "draft" as const },
  ];
  const { selected, text, hint } = brief(explanation, [...source, ...bad]);
  assert.deepEqual(selected.map(e => e.key).sort(), ["analogy", "behavior_examples", "language"]);
  assert.match(text, /形象的类比/);
  assert.match(text, /具体例子/);
  assert.match(hint!, /数学建模与统计分析/);
  assert.doesNotMatch(text, /闲聊|活动|会议|private|最近聊过|Agent|资料中有/);
  assert.match(brief("什么是相变", [{ ...analogy, value: "用类比解释陌生概念。" }]).text, /用类比/);
});

test("additional context requires caller opt-in and fully authorized scopes", () => {
  assert.deepEqual(brief(explanation, source, { scopes: ["global", domain] }).selected, [language, example]);
  for (const allowTaskContext of [false, undefined]) {
    const { selected, hint } = brief(explanation, source, { allowTaskContext });
    assert.deepEqual(selected, [language, example]);
    assert.equal(hint, undefined);
  }
  assert.equal(brief(explanation, source, { scopes: ["global", casual] }).hint, undefined);
  assert.equal(brief(explanation, source, { user_id: "other" }).text, "");
});

test("course titles, retrieval and content production do not trigger teaching preferences", () => {
  for (const q of [
    "从往年编译原理资料中组一套试卷", "找到编译原理里的全部知识点", "数据库原理都有哪些资料？",
    "帮我翻译这段话：什么是回归？", "润色一下我的自我介绍", "为研讨会写一篇介绍数据库的博客",
    "介绍一下你能做什么", "讲讲你刚找到的笔记",
  ]) {
    assert.deepEqual(taskSupplementScopes(q, domain), [], q);
    assert.deepEqual(brief(q).selected, [language], q);
  }
});

test("short explanations and quantitative tasks work across subjects without fitting to names", () => {
  for (const q of ["说说毕达哥拉斯定理", "介绍一元二次方程", "Explain the quadratic formula"]) {
    const inferred = classifyScenarioDomain(q);
    assert.equal(inferred, domain);
    assert.match(brief(q, source, { domain: inferred }).hint!, /数学建模与统计分析/, q);
  }
  assert.equal(brief("先用一句话解释微分方程，然后举例").selected.length, 3);
  assert.equal(brief(explanation + "。".repeat(1200) + "不要根据我之前的偏好").text, "");
});

test("approved general teaching routines travel to new questions, never to unrelated tasks", () => {
  function approved(statement: string) {
    const candidate = externalPreference(statement);
    assert.ok(candidate);
    return entry(candidate.key, candidate.value, {
      category: candidate.category, scope: candidate.scope, origin: "inferred",
      evidence: { source_session_id: "agent:codex", excerpt: "private" },
    });
  }
  const teaching = approved("以后讲概念时，先举个例子。");
  const metaphor = approved("以后解释抽象概念时，先打个比方。");
  const topical = approved("以后解释流体力学概念时，先说基本假设。");
  const drafts = { ...teaching, status: "draft" as const };
  const candidates = [teaching, metaphor, topical, drafts];
  for (const q of ["什么是余弦相似度？", "帮我介绍下信息熵。", "Explain conditional probability."]) {
    const { selected, text } = brief(q, candidates);
    assert.deepEqual(selected, [teaching, metaphor], q);
    assert.doesNotMatch(text, /private|codex/);
  }
  for (const q of [
    "帮我讲讲复利，不用举例。", "介绍下酸碱平衡，只给公式。", "查找解释抽象概念的笔记。",
    "请出几道讲概念的题。", "给我出两道解释抽象概念的题。", "帮我写一份介绍团队的报告。",
    "写一篇介绍机器学习的博客。", "概念清单", "介绍一下你自己", "什么是复利？不要用我的偏好。",
  ]) assert.deepEqual(brief(q, candidates).selected, [], q);
  assert.deepEqual(brief("介绍下复利，不用打比方。", candidates).selected, [teaching]);
  const noExample = approved("以后讲概念时，不要举例。");
  const noMetaphor = approved("以后讲概念时，别用类比。");
  assert.deepEqual(brief("什么是复利？举个例说明。", [noExample]).selected, []);
  assert.deepEqual(brief("介绍下复利，打个比方。", [noMetaphor]).selected, []);
  assert.deepEqual(brief("讲解下复利，不用举例。", [approved("以后讲概念时，加个示例。")]).selected, []);
});

test("topic hints require independent evidence, consistent subject and a compatible user request", () => {
  for (const altered of [
    { ...history, status: "rejected" as const }, { ...history, user_id: "other" },
    { ...history, scope: "ws:private" }, { ...history, evidence: library.evidence },
    { ...history, value: "最近聊过「大模型」。" }, { ...history, value: "其他文字「统计建模」" },
  ]) {
    assert.equal(brief(explanation, [analogy, library, altered]).hint, undefined);
  }
  assert.equal(brief(explanation, [language, history, library]).hint, undefined);
  assert.equal(brief("什么是论文学术规范").hint, undefined);
  assert.match(brief("介绍一下大模型的向量检索", source, {
    domain: "domain:ai_agent", scopes: ["global", casual, "domain:ai_agent"],
  }).hint!, /人工智能与 Agent 工程/);
  assert.equal(brief(explanation + "，用热水举例").hint, undefined);
  assert.match(brief(explanation + "：参数、应用场景；未指定举例方式").hint!, /数学建模与统计分析/);
  assert.equal(brief(explanation + "，我零基础").hint, undefined);
  assert.equal(brief(explanation, [...source, entry("field", "有流体力学背景。", { category: "domain_context" })]).hint, undefined);
  assert.deepEqual(brief(explanation + "，不要用比喻").selected, [language, example]);
  assert.deepEqual(brief(explanation + "，只给公式").selected, [language]);
  assert.equal(brief(explanation + "，不用参考我的用户画像").text, "");
  assert.equal(brief(explanation + "，不要参考任何偏好").text, "");
  assert.deepEqual(brief(explanation + "，严禁举例").selected, [language]);
  assert.ok(!brief(explanation + "，需要英文回答").selected.includes(language));
  for (const query of ["解释一下 Excel 公式", "怎么理解化学方程式配平", explanation + "，给小学生听",
    explanation + "，用日常生活中的例子"]) assert.equal(brief(query).hint, undefined, query);
});

test("legacy topic templates provide only a bounded suggestion after confirmed preferences", () => {
  const { hint, selected, text } = brief(explanation, [
    ...source.slice(0, 3),
    { ...library, value: "核心关注：数学建模与统计分析（约 53%）跨「内部项目」" },
    { ...history, value: "在近期几轮对话中，持续聚焦于「统计建模」等方向。" },
  ]);
  assert.match(hint!, /数学建模与统计分析/);
  assert.doesNotMatch(text, /53%|内部项目|private|聚焦/);
  const plain = formatTaskBrief(selected, 600);
  assert.deepEqual(formatTaskBrief(selected, plain.text.length, hint), { text: plain.text, truncated: true });
});
