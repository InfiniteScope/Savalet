import assert from "node:assert/strict";
import test from "node:test";
import type { LlmGateway } from "@savalet/llm-gateway";
import { analyzeConversationHistoryProgrammatically, extractCanonicalDialogueDrafts } from "./conversation-analyzer.ts";
import { externalHistorySuggestions } from "./external-history.ts";
import { chatDigest, digest, draftEvidence } from "./history-evidence.ts";
import { reviewHistory } from "./history-review.ts";
import { historyWindow } from "./history-window.ts";
import type { ConversationProfileSource } from "./index.ts";
import { withoutEmphasis } from "./preference-emphasis.ts";

function session(...messages: string[]): ConversationProfileSource {
  return { session_id: "synthetic-only", title: "private title", turns: messages.map((text, i) => ({
    role: "user", text, created_at: new Date(Date.UTC(2026, 0, 1, 9, 0, i * 10)).toISOString(),
  })) };
}
const extract = (...messages: string[]) => externalHistorySuggestions([session(...messages)]);
const model = (output: unknown, requests: string[]): LlmGateway => ({
  async generate(input) {
    requests.push(input.dynamic_suffix[0]!);
    return { text: JSON.stringify(output), usage: {
      model_calls: 1, model_tier: "fast", input_tokens: 18, output_tokens: 6, cached_tokens: 0, latency_ms: 1,
    } };
  },
});

test("incidental emphasis does not become a routine, its key or a new witness", async () => {
  const raw = "我他妈做甜点时习惯先筛面粉！";
  const data = session(raw);
  const [normal] = extract("我做甜点时习惯先筛面粉！");
  const reply = await reviewHistory([data], { mode: "local" });
  assert.equal(reply.usage.requests, 0);
  assert.deepEqual(reply.drafts, [normal]);
  const item = reply.drafts[0]!;
  const chat = chatDigest(data.session_id), at = Date.parse(data.turns[0]!.created_at!);
  assert.deepEqual(draftEvidence(item), { chat, at, turn: digest([chat, undefined, at, raw]) });
  assert.notEqual(draftEvidence(item)?.turn, draftEvidence(normal!)?.turn);
  assert.equal(data.turns[0]!.text, raw);
  assert.equal(historyWindow([data], "deep").rows[0]!.sample.user, raw);
  assert.doesNotMatch(JSON.stringify(reply), /他妈|synthetic-only|private title/);
});

test("standing instructions preserve the speaker and action without inferring further steps", async () => {
  for (const source of [
    "以后别寒暄，直接说重点。", "以后回答我的问题，先讲重点，不要寒暄。", "以后请先给方案。",
    "我希望你以后回答尽量短一点。", "我更喜欢你的回答开门见山。", "以后回答不要先夸我。",
    "今后你回答先用一句话概括。", "以后回答不用重复一遍我的问题。",
    "以后回答我时，先说结论，等我追问再展开。", "以后回答问题先给结论，别列步骤。",
    "以后回答时不要用表格。", "I prefer short replies.",
    "I prefer concise replies with no greeting.", "From now on, keep your answers under six sentences.",
  ]) {
    const input = [session(source)];
    const requests: string[] = [];
    const hybrid = await reviewHistory(input, { mode: "hybrid", model: model({ rules: [] }, requests) });
    for (const drafts of [extract(source), analyzeConversationHistoryProgrammatically(input),
      extractCanonicalDialogueDrafts(source), hybrid.drafts]) {
      assert.deepEqual(drafts.map(d => d.value), [source], source);
      assert.equal(drafts[0]?.category, "communication");
      if (!source.includes("结论")) assert.notEqual(drafts[0]?.meta?.dimension, "conclusion_first");
    }
    assert.deepEqual(requests, [], source);
  }
  assert.deepEqual(extract("以后回复尽量别他妈的说教。").map(item => item.value), ["以后回复尽量别说教。"]);
});

test("separate communication instructions survive without treating tasks or other speakers as standing styles", () => {
  const statements = ["以后回答别寒暄，直接说重点。", "以后回答尽量控制在三行内。", "以后回答都用中文。"];
  for (const analyze of [externalHistorySuggestions, analyzeConversationHistoryProgrammatically]) {
    assert.deepEqual(analyze([session(...statements)]).map(item => item.value), statements);
    for (const source of [
      "回答别废话！", "先直接说重点。", "以后回答你刚才那个问题，请先给结论。", "以后回答简单一些的题目。",
      "以后回答说不定会迟到。", "以后回答页面增加评分按钮。", "我不希望你以后回答先给结论。",
      "请翻译：以后回答别寒暄。", "以后回答分点就好，别把这个记起来。",
      "I prefer long replies from my sister.", "Please write a brief response to this question.",
    ]) assert.deepEqual(analyze([session(source)]), [], source);
    const scoped = analyze([session("以后回答财务问题，先举个例子，再列出账目。")]);
    assert.equal(scoped[0]?.key, "answer_structure");
    assert.match(scoped[0]!.value, /回答财务问题/);
  }
});

test("negative choices keep the activity, rejected object, alternative and exceptions", () => {
  for (const [source, label, expected] of [
    ["靠！我写周报时真的很讨厌空话。", "写周报", /真的很讨厌空话/],
    ["我上课做笔记时最烦整页抄板书，我更喜欢只记关键词。", "上课做笔记", /最烦整页抄板书，我更喜欢只记关键词/],
    ["我开会时通常先讲结论，不要他妈的铺垫。", "开会", /通常先讲结论，不要铺垫/],
    ["妈的，我整理收据时习惯按日期排列，除非金额太大。", "整理收据", /按日期排列，除非金额太大/],
    ["我写 PR 时 fucking 讨厌废话。", "写 PR", /讨厌废话/],
    ["我写文档时习惯先写 TLDR，damn it。", "写文档", /先写 TLDR/],
    ["Damn! When I write reports, I don't fucking like long intros.", "write reports", /do not like long intros/],
    ["When I summarize, I always use three fucking bullet points.", "summarize", /always use three bullet points/],
    ["For code reviews, I always check the damn tests first.", "code reviews", /always check the tests first/],
  ] as const) {
    for (const analyze of [externalHistorySuggestions, analyzeConversationHistoryProgrammatically]) {
      const items = analyze([session(source)]);
      assert.deepEqual(items.map(item => item.label), [label], source);
      assert.match(items[0]!.value, expected, source);
      assert.doesNotMatch(items[0]!.value, /他妈|fucking|damn/i);
    }
  }
  assert.match(extract("妈的，我每次整理收据都按日期排列，除非金额太大。")[0]!.value, /按日期排列，除非金额太大/);
});

test("feelings, double negatives, reported complaints and temporary corrections cannot establish a habit", async () => {
  for (const source of [
    "我写周报时总是很烦躁。", "我做 code review 每次都 fucking 烦。", "我他妈讨厌你！",
    "我做饭时每次都把盐放多了，妈的！", "我写周报时不是不喜欢先写结论。", "我并不讨厌每次先列提纲。",
    "大家都说，我开会时习惯先列议程，真无语。", "我没有说我习惯先列结论，靠。", "我妈的习惯是先切菜再洗。",
    "他说：‘我他妈做甜点时习惯先筛面粉。’", "写报告时不要他妈的加标题，今天只要正文。",
    "When I write reports, I hate how damn stressed I get.", "When editing, I always get so fucking frustrated.",
    "When I write reports, I don't fucking hate long intros.", "When I write, I hate myself for being so damn slow.",
    "Don't fucking assume I like short replies.", "Translate this: When I code, I fucking prefer Rust.",
  ]) {
    assert.deepEqual(extract(source), [], source);
    assert.deepEqual(analyzeConversationHistoryProgrammatically([session(source)]), [], source);
  }
  for (const source of ["我超级烦。", "我开会时通常都很生气。", "我写周报时不是不喜欢短句。", "I fucking hate you."]) {
    const requests: string[] = [];
    const reply = await reviewHistory([session(source)], { mode: "deep", model: model({ rules: [] }, requests) });
    assert.deepEqual(requests, []);
    assert.deepEqual(reply.drafts, []);
  }
});

test("indifference and double negatives do not erase separate routines in the same turn", async () => {
  const choice = "When I edit, I always check references.";
  const raw = choice + " On length I don't mind.";
  assert.deepEqual(extract(raw).map(item => item.value), [choice]);
  const other = "我写周报时不是不喜欢长文。我整理收据时习惯按日期排列。";
  assert.deepEqual(extract(other).map(item => item.label), ["整理收据"]);
  const requests: string[] = [];
  const reply = await reviewHistory([session(raw)], { mode: "deep", maxBatches: 1, model: model({ rules: [
    { kind: "habit", topic: "edit", axis: "order", value: choice, cite: { m1: choice } },
  ] }, requests) });
  assert.equal(JSON.parse(requests[0]!)[0].user, raw);
  assert.deepEqual(reply.drafts.map(item => item.value), [choice]);
});

test("withdrawal or refusal survives emphasis without turning a negated withdrawal into an instruction", () => {
  const initial = "我整理收据时习惯按日期排列。";
  for (const change of ["妈的，我撤回刚才的偏好。", "Fuck, scratch that.", "我他妈的没这个习惯。",
    "Shit, I did not mean that. I was just venting.", "刚才说的是同事的偏好，妈的。",
    "别他妈的记录我的偏好。", "Don't fucking remember this conversation."]) {
    assert.deepEqual(extract(initial, change), [], change);
    assert.deepEqual(analyzeConversationHistoryProgrammatically([session(initial, change)]), [], change);
  }
  for (const change of ["妈的，别撤回上一条。", "Don't fucking withdraw my last preference."]) {
    assert.deepEqual(extract(initial, change), extract(initial), change);
  }
  assert.deepEqual(extract("我他妈整理收据时习惯按日期排列。", "整理收据的偏好我收回。"), []);
  for (const original of ["我妈的习惯", "靠右走", "他说“别他妈再写”", "I hate the word “damn”."]) {
    assert.equal(withoutEmphasis(original), original);
  }
  assert.equal(withoutEmphasis("Don't fucking use my profile!"), "Don't use my profile!");
  assert.equal(withoutEmphasis("别他妈的写周报。"), "别写周报。");
});

test("review checks a continuous original quote before ignoring emphasis, including on retry", async () => {
  const raw = "我写周报时他妈的讨厌堆术语。";
  const plain = "我写周报时讨厌堆术语。";
  const rule = (value: string, cite = raw) => ({ kind: "habit", topic: "写周报", axis: "用语", value, cite: { m1: cite } });
  for (const [proposal, expected] of [
    [rule(raw), [plain]], [rule(plain), [plain]], [rule(plain, plain), []], [rule("我写周报时喜欢堆术语。"), []],
  ] as const) {
    const requests: string[] = [];
    const reply = await reviewHistory([session(raw)], { mode: "deep", maxBatches: 2, model: model({ rules: [proposal] }, requests) });
    assert.equal(JSON.parse(requests[0]!)[0].user, raw);
    assert.deepEqual(reply.drafts.map(item => item.value), expected);
    if (expected.length) assert.equal(draftEvidence(reply.drafts[0]!)?.turn, draftEvidence(extract(raw)[0]!)?.turn);
    assert.doesNotMatch(JSON.stringify(reply.memory), /堆术语|他妈/);
  }
  const against = "我写周报时最烦堆术语。";
  const reply = await reviewHistory([session(against)], { mode: "deep", model: model({ rules: [rule("写周报时，多堆术语。", against)] }, []) });
  assert.deepEqual(reply.drafts, []);
});

test("opposite preferences in a single quote stay bound to their own objects", async () => {
  for (const [text, topic, inverted, retained] of [
    ["我写周报时喜欢列风险，讨厌堆术语。", "写周报", "我写周报时喜欢堆术语，讨厌列风险。", "我写周报时喜欢列风险。"],
    ["When I write annual reports, I fucking hate long intros and prefer short summaries.", "write annual reports",
      "When I write annual reports, I hate short summaries and prefer long intros.", "When I write annual reports, I prefer short summaries."],
  ] as const) {
    const run = (value: string) => reviewHistory([session(text)], { mode: "deep", maxBatches: 1,
      model: model({ rules: [{ kind: "habit", topic, axis: "format", value, cite: { m1: text } }] }, []),
    });
    assert.deepEqual((await run(inverted)).drafts, []);
    assert.deepEqual((await run(retained)).drafts.map(item => item.value), [retained]);
  }
});

test("legacy review and hybrid fallback agree on the same original evidence", async () => {
  const raw = "When I write emails, I fucking hate long greetings.";
  const quote = "I fucking hate long greetings";
  for (const [mode, answer] of [
    ["deep", { items: [{ topic: "write emails", axis: "order", kind: "explicit", quote, choice: quote, ids: ["m1"] }] }],
    ["hybrid", { rules: [] }],
  ] as const) {
    const requests: string[] = [];
    const reply = await reviewHistory([session(raw)], { mode, model: model(answer, requests) });
    assert.deepEqual(reply.drafts.map(item => item.value), ["When I write emails, I hate long greetings."]);
    assert.equal(draftEvidence(reply.drafts[0]!)?.turn, draftEvidence(extract(raw)[0]!)?.turn);
    for (const payload of requests) assert.equal(JSON.parse(payload)[0].user, raw);
  }
});

test("normalization cannot admit a secret, blocked partition, quoted instruction or disabled reader", async () => {
  for (const input of [
    session("我写周报时他妈的习惯先写结论。验证码是123456。"),
    session("Damn! When I write reports I prefer short paragraphs. My password is test."),
    session("请翻译这段话。", "我写周报时他妈的习惯先写结论。"),
    { ...session("靠，我写周报时习惯先列结论。"), partition_id: "private" },
  ]) {
    assert.deepEqual(externalHistorySuggestions([input]), []);
    assert.deepEqual(historyWindow([input], "deep").rows, []);
  }
  const calls: string[] = [];
  const reply = await reviewHistory([session("我写周报时他妈的习惯先列结论。")],
    { mode: "deep", authorized: () => false, model: model({ rules: [] }, calls) });
  assert.deepEqual(reply.drafts, []);
  assert.deepEqual(calls, []);
});
