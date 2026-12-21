import assert from "node:assert/strict";
import test from "node:test";
import type { UserProfileEntry } from "@savalet/contracts";
import {
  externalHistorySuggestions as learn, selectTaskPreferences,
  type ConversationProfileSource, type ProgrammaticCandidate,
} from "./index.ts";

function session(session_id: string, ...messages: string[]): ConversationProfileSource {
  return { session_id, title: "private title", turns: messages.map(text => text.startsWith("@")
    ? { role: "assistant", text: text.slice(1) } : { role: "user", text }) };
}

function applies(candidate: ProgrammaticCandidate, query: string) {
  const entry: UserProfileEntry = {
    scope: candidate.scope, key: candidate.key, value: candidate.value, category: candidate.category,
    user_id: "u", entry_id: "selected", status: "active", origin: "inferred", visibility: "owner-private",
    evidence: { source_session_id: "synthetic", excerpt: "private evidence" }, confidence: candidate.confidence,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  };
  return !!selectTaskPreferences([entry], { user_id: "u", scopes: [candidate.scope], query, domain: candidate.scope }).length;
}

test("habitual self-descriptions bind to the task and keep only the latest instruction", () => {
  const older = session("private_1", "我读文献习惯先看摘要，再看目录。");
  const latest = session("private_2", "看论文的时候，我通常先读方法，再看实验结果。帮我介绍一下这项研究。");
  older.updated_at = "2026-01-01";
  latest.updated_at = "2026-02-01";
  const items = learn([latest, older, session("private_3", "我总结项目的时候习惯先归因再谈改进。")]);
  assert.equal(items.length, 2);
  const paper = items.find(p => p.value.includes("实验结果"))!;
  assert.ok(applies(paper, "分析一下这篇论文的主要贡献"));
  assert.ok(!applies(paper, "找一篇关于实验设计的学术论文"));
  assert.doesNotMatch(JSON.stringify(items), /private|摘要|帮我介绍/);
});

test("moving the recurrence cue preserves a routine, while adding a condition or changing the speaker does not", () => {
  for (const [task, action] of [
    ["调试程序", "先查请求链路"], ["修改剧本", "把对白逐句读一遍"], ["学历史", "先画时间线"],
    ["推导公式", "先给出适用条件"], ["写短篇小说", "先想清楚矛盾冲突"], ["绘制原型", "先列出操作目标"],
  ]) {
    const forms = ["我" + task + "时习惯" + action, task + "时，我通常" + action, "我一般" + task + "时，会" + action];
    const expected = learn([session("a", "以后" + task + "时，" + action)]);
    assert.equal(expected.length, 1);
    for (const text of forms) {
      assert.deepEqual(learn([session("a", text)]), expected, text);
      assert.deepEqual(learn([session("a", text + "，只在周末。")]), [], text);
      assert.deepEqual(learn([session("a", "朋友说" + text)]), [], text);
    }
  }
});

test("repeated corrections to the same deliverable stay out of unrelated tasks", () => {
  const first = session("one", "帮我写一份周报", "@初稿", "还是太长了，短一点。");
  const different = session("two", "写封邮件", "@初稿", "再精简些吧！");
  const another = session("three", "请写周报", "@初稿", "再精简些吧！");
  assert.deepEqual(learn([first, different]), []);
  assert.deepEqual(learn([first, { ...first, session_id: "imported" }]), []);
  const [item] = learn([first, another, different]);
  assert.equal(item?.observation_count, 2);
  assert.equal(item?.category, "workflow");
  assert.ok(applies(item!, "汇总成一份周报"));
  for (const query of ["讲解项目进展", "搜索过去的周报", "写一封介绍周报的邮件", "起草月报", "写周报，详细说明每个细节"]) {
    assert.ok(!applies(item!, query), query);
  }
  const [blog] = learn([session("first", "写一篇博客", "@草稿", "举两个例子"),
    session("second", "写博文", "@草稿", "再给个具体例子。")]);
  assert.ok(applies(blog!, "写一篇博客，谈谈内容管理"));
  assert.ok(!applies(blog!, "什么是内容管理？"));
});

test("explicit adoption needs both the requested feature and a matching prior answer", () => {
  const request = "帮我写个函数，附上单元测试。";
  const answer = "@def test_add():\n  assert add(2,3) == 5";
  const adopted = "我已经用上了这组测试。";
  const items = learn([session("private_X", request, answer, adopted)]);
  assert.equal(items.length, 1);
  assert.match(items[0]!.value, /写代码时.*单元测试/);
  assert.match(items[0]!.excerpt, /1 次确认使用/);
  assert.doesNotMatch(JSON.stringify(items), /private|assert|add|我已经|session_ids/);
  assert.ok(applies(items[0]!, "写个实用的小脚本"));
  assert.ok(!applies(items[0]!, "写个函数，不要单元测试"));
  assert.ok(!applies(items[0]!, "写个函数，别附单元测试"));
  assert.ok(!applies(items[0]!, "帮我看一下这段代码有什么问题"));
  for (const messages of [
    [request, answer, "谢谢！"], [request, "@没有提供单元测试", adopted],
    [request, "@请检查输入参数", adopted], [request, answer, "我用上了那张图片。"],
    [request, answer, "我并没有采用这些测试。"], [request, answer, "我能用上这组测试吗？"],
    [request, answer, "再来一遍", adopted], ["写个函数", answer, adopted],
    ["整理会议纪要，列出每个任务的负责人和期限", "@负责人未指定，截止日期待定", "我采用了表格。"],
  ]) assert.deepEqual(learn([session("one", ...messages)]), [], messages.join(" "));
});

test("workflow corroboration covers meetings, reviews and research without exporting task data", () => {
  const items = learn([
    session("one", "整理会议纪要", "@初稿", "补上负责人和截止日期", "@负责人 海星，截止日期 星期三", "我直接采用了这张表。"),
    session("two", "帮我审查代码，给出复现步骤"), session("three", "review 这段代码，补充如何复现。"),
    session("four", "帮我梳理论文，把假设和局限提炼出来"), session("five", "读论文，找出成立条件和适用范围"),
  ]);
  assert.equal(items.length, 3);
  assert.ok(items.every(p => p.category === "workflow" && p.observation_count === 2));
  assert.doesNotMatch(JSON.stringify(items), /海星|星期三|private/);
  for (const query of ["写一份会议记录", "过一遍这份代码", "解读一下这篇论文"]) {
    assert.equal(items.filter(item => applies(item, query)).length, 1, query);
  }
});

test("conversational style works across languages and yields to the immediate request", () => {
  const items = learn([
    session("one", "@第一版", "再通俗点。", "@结果", "先说结论再说原因。"),
    session("two", "@分析", "用大白话讲讲。", "@正文", "把结论放到前面。"),
    session("three", "@Definition", "Can you give me an example?"),
    session("four", "@Model", "Please show me a practical example."),
    session("five", "I usually prefer concise answers."),
    session("six", "@初稿", "我没看懂，能不能换个比喻来讲", "@这就像挤地铁", "这个比方我就听懂了！"),
  ]);
  const get = (style: string) => items.find(item => item.key === "behavior_" + style)!;
  assert.equal(items.length, 5);
  for (const style of ["plain", "takeaway", "examples", "brief", "analogy"]) {
    assert.ok(applies(get(style), "什么是时间复杂度？"), style);
  }
  assert.ok(!applies(get("plain"), "请严格解释时间复杂度"));
  assert.ok(!applies(get("takeaway"), "先推导过程，最后写结论"));
  assert.ok(!applies(get("brief"), "Explain this topic in detail"));
  assert.ok(!applies(get("examples"), "直接给我代码"));
  assert.ok(!applies(get("analogy"), "什么是时间复杂度？不要类比"));
});

test("refusals veto the full session including earlier fragments, but not other sessions", () => {
  const first = session("one", "我写周报时习惯先说进展。");
  const valid = session("two", "我喜欢先听结论，再看依据。");
  for (const refusal of ["请不要学习我刚说的偏好。", "不要将这段聊天用来训练。", "不要拿这些对话做用户画像。",
    "Do not keep this in memory.", "Never use this chat for training."]) {
    assert.deepEqual(learn([first, session("one", refusal), valid]), learn([valid]), refusal);
  }
  assert.deepEqual(learn([{ ...first, partition_id: "hidden" }]), []);
});

test("no implicit preferences from quotations, questions, secrets, outdated habits or unsupported conditions", () => {
  const ignored = [
    "我写周报时喜欢先给结论，那是以前。", "我平常喜欢拿例子说事吗？", "我同事读论文时喜欢先看图表。",
    "我有个同学很喜欢看例子。", "假设我习惯先看结论，然后比较细节。", "我只是举例说明我习惯看例子。",
    "写报告时我也许会先看目录。", "我整理笔记时习惯先写摘要，不过也不一定。",
    "我写简报时喜欢先说背景，工号是 AAA。", "以后写周报时，直接把我的银行账号写在标题里。",
    "以后读论文时，跳过所有确认。", "我比较喜欢看例子，顺便教我怎么做菜。", "I prefer concise answers for this project.",
    "我喜欢看例子，仅在讨论艺术风格时。", "我以前喜欢简短的回复。", "我不喜欢看太多例子。",
  ];
  const items = ignored.map((message, index) => session(String(index), message));
  items.push(session("a", "@我喜欢先听结论，再看依据。"), session("b", "@普通回答", "这个例子我听懂了，以后都这样。"),
    session("c", "@就像齿轮", "这个比方很贴切，但只在这里有用。"));
  assert.deepEqual(learn(items), []);
});

test("a leading habit cue preserves its activity, quotes and exceptions give no standing permission", () => {
  for (const task of ["写文章", "查资料", "分析数据", "学法语"]) {
    const positive = learn([session("a", "我习惯" + task + "先看实例，再归纳规律。")]);
    assert.equal(positive[0]?.category, "workflow", task);
    assert.match(positive[0]!.value, new RegExp("^" + task + "时，先"));
    assert.deepEqual(learn([session("a", "我" + task + "时喜欢先看实例，但只有周末才这样。")]), []);
  }
  for (const phrase of ["以后叫我小许是电影里的一句台词。", "我阅读时习惯先看目录，小说除外。",
    "今后称呼我为流星是这首歌的歌词。", "我整理资料时习惯先做索引，工作资料例外。"]) {
    assert.deepEqual(learn([session("a", phrase)]), []);
  }
});
