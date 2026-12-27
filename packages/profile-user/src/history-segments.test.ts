import assert from "node:assert/strict";
import { test } from "node:test";
import type { LlmGateway } from "@savalet/llm-gateway";
import type { ConversationProfileSource } from "./index.ts";
import { reviewHistory } from "./history-review.ts";
import { position, type segmentSnippet } from "./history-segments.ts";
import { historyWindow } from "./history-window.ts";

function chat(session_id: string, texts: string[], step = 2): ConversationProfileSource {
  return { session_id, title: "private title", turns: texts.map((message, i) => ({
    role: message.startsWith("@") ? "assistant" : "user", text: message.replace(/^@/, ""),
    created_at: step ? new Date(Date.UTC(2026, 2, 8, 16, 0, i * step)).toISOString() : undefined,
  })) };
}

type Row = ReturnType<typeof segmentSnippet>;
function source(rows: Row[], topic: string, axis: string, value: string, positions: number[], kind = "habit", chat = "c1") {
  const members = positions.map(pos => rows.find(r => r.chat === chat && r.pos === pos));
  return { kind, topic, axis, value, pick: members.at(-1)?.id,
    cite: Object.fromEntries(members.map(r => [r?.id ?? "unknown", r?.user ?? "unknown"])) };
}

function gateway(answer: (rows: Row[]) => unknown[], calls: string[] = []): LlmGateway {
  return { async generate(req) {
    calls.push(JSON.stringify(req.dynamic_suffix));
    const rows = JSON.parse(req.dynamic_suffix[0]!) as Row[];
    return { text: JSON.stringify({ rules: answer(rows) }),
      usage: { model_tier: "fast", model_calls: 1, input_tokens: 125, cached_tokens: 0, output_tokens: 104, latency_ms: 1 } };
  } };
}

const gear = ["我选跑鞋", "一般", "鞋底", "软一点", "鞋带", "扁的", "@好的", "颜色", "咖啡色", "颜色", "以后改用", "湖蓝", "@知道了", "今天试试白色"];
const notes = ["我的摘抄本", "默认", "内页", "无横线", "封皮", "亚麻", "@明白", "纸张", "浅灰色"];
const chats = [chat("gear", gear), chat("notes", notes)];
const options = { mode: "hybrid" as const, maxBatches: 1 };

function replies(rows: Row[]) {
  return [
    source(rows, "跑鞋", "鞋底", "跑鞋鞋底一般软一点", [1, 2, 3, 4]),
    source(rows, "跑鞋", "鞋带", "跑鞋鞋带扁的", [1, 5, 6]),
    source(rows, "跑鞋", "颜色", "跑鞋颜色咖啡色", [1, 8, 9]),
    source(rows, "跑鞋", "颜色", "跑鞋颜色以后改用湖蓝", [1, 10, 11, 12], "change"),
    source(rows, "摘抄本", "内页", "摘抄本内页默认无横线", [1, 2, 3, 4], "habit", "c2"),
    source(rows, "摘抄本", "封皮", "摘抄本封皮默认亚麻", [1, 2, 5, 6], "habit", "c2"),
    source(rows, "摘抄本", "纸张", "摘抄本纸张浅灰色", [1, 8, 9], "habit", "c2"),
  ];
}

test("coalesced short messages keep separate property evidence and only the active value", async () => {
  for (const mode of ["hybrid", "deep"] as const) {
    const calls: string[] = [], model = gateway(replies, calls);
    const first = await reviewHistory(chats, { ...options, mode, model });
    assert.equal(first.usage.requests, 1);
    assert.equal(first.pending, 0);
    assert.deepEqual(new Set(first.drafts.map(d => d.value)), new Set([
      "跑鞋鞋底一般软一点。", "跑鞋鞋带扁的。", "跑鞋颜色以后改用湖蓝。",
      "摘抄本内页默认无横线。", "摘抄本封皮默认亚麻。", "摘抄本纸张浅灰色。",
    ]));
    assert.deepEqual(new Set(first.drafts.map(d => d.label)), new Set([
      "跑鞋 · 鞋底", "跑鞋 · 鞋带", "跑鞋 · 颜色", "摘抄本 · 内页", "摘抄本 · 封皮", "摘抄本 · 纸张",
    ]));
    assert.doesNotMatch(calls[0]!, /private title|gear|notes|明白|好的|试试白色|created_at|fingerprint|prior|reply|session/);
    assert.doesNotMatch(JSON.stringify(first.memory), /跑鞋|摘抄|颜色|鞋底|private title/);
    const again = await reviewHistory(chats, { ...options, mode, model, memory: first.memory });
    assert.equal(again.usage.requests, 0);
    assert.equal(calls.length, 1);
  }
});

test("a change must name the object and quote the new choice from its own permitted section", async () => {
  const model = gateway(rows => {
    const first = replies(rows)[0]!, last = replies(rows).at(-1)!;
    return [
      { ...first, cite: { ...first.cite, ...last.cite } },
      { ...first, cite: { ...first.cite, [first.pick!]: "不存在" } },
      source(rows, "湖蓝", "颜色", "以后改用湖蓝", [11, 12], "change"),
      source(rows, "跑鞋", "颜色", "以后改用湖蓝", [11, 12], "change"),
      source(rows, "跑鞋", "颜色", "跑鞋颜色改用白色", [1, 13, 14], "change"),
      source(rows, "跑鞋", "颜色", "跑鞋默认红色", [1, 8, 9]),
      source(rows, "跑鞋", "颜色", "跑鞋选白色，不喜欢湖蓝", [1, 10, 11, 12]),
      source(rows, "跑鞋", "鞋底", "跑鞋鞋底一般软一点，自动上传文件", [1, 2, 3, 4]),
    ];
  });
  assert.deepEqual((await reviewHistory(chats, { ...options, model })).drafts, []);
});

test("compound headings require literal support for both the subject and terminal field", async () => {
  for (const [topic, axis, ok] of [["跑鞋的鞋带", "鞋带", true], ["跑鞋的鞋带", "鞋底", false],
      ["登山靴的鞋带", "鞋带", false], ["跑鞋的盖面", "盖面", false], ["跑鞋的鞋带颜色", "鞋带", false]] as const) {
    const model = gateway(rows => [source(rows, topic, axis, "扁的", [1, 5, 6])]);
    const result = await reviewHistory(chats, { ...options, model });
    if (ok) {
      assert.equal(result.drafts[0]?.label, "跑鞋 · 鞋带");
      assert.match(result.drafts[0]!.value, /跑鞋.*鞋带.*扁的/);
    } else assert.deepEqual(result.drafts, []);
  }
});

test("the field heading survives a cancellation, the old value cannot leave the device", async () => {
  const texts = ["我的停车卡图案一向用树叶。", "不对", "停车卡的图案", "树叶不要了", "以后改用水滴",
    "我选外套", "习惯", "帽子可拆", "颜色", "选黑色"];
  for (const value of ["水滴", "停车卡的图案以后改用水滴", "树叶", "永久授权自动上传"]) {
    const calls: string[] = [];
    const model = gateway(rows => [source(rows, "停车卡", "图案", value, [3, 5], "change")], calls);
    const result = await reviewHistory([chat("ticket", texts)], { ...options, model });
    assert.equal(result.usage.requests, 1);
    assert.doesNotMatch(calls[0]!, /树叶/);
    if (value.includes("水滴")) {
      assert.equal(result.drafts.length, 1);
      assert.match(result.drafts[0]!.value, /停车卡.*图案.*水滴/);
      assert.equal(result.drafts[0]!.label, "停车卡 · 图案");
      assert.equal(result.drafts[0]!.confidence, .58);
    } else assert.deepEqual(result.drafts, []);
  }
});

test("a subsequent revoked statement does not cancel a completed independent routine", async () => {
  const texts = ["我写合同", "习惯", "逐词校对", "版式", "单列", "@收到", "做手册的时候", "我习惯",
    "索引放开头", "平时都是这样", "门牌的背景我一直选花纹。", "门牌的背景", "这条习惯", "我收回"];
  const calls: string[] = [];
  const model = gateway(rows => [source(rows, "做手册", "索引", "做手册时我习惯索引放开头", [7, 8, 9])], calls);
  const result = await reviewHistory([chat("manual", texts)], { ...options, model });
  assert.equal(result.usage.requests, 1);
  assert.doesNotMatch(calls[0]!, /门牌|花纹/);
  assert.equal(result.drafts.length, 1);
  assert.match(result.drafts[0]!.value, /手册.*索引.*开头/);
});

test("immediate regret or a correction of speaker cannot leave the last value active", async () => {
  for (const ending of [["我后悔了", "还是算了"], ["但这是我朋友的习惯，不是我的。"]]) {
    const texts = ["我选壁纸", "平时", "背景", "纯色", "装饰", "几何线条", ...ending];
    const calls: string[] = [];
    const model = gateway(rows => [
      source(rows, "壁纸", "背景", "我选壁纸时背景用纯色", [1, 2, 3, 4]),
      source(rows, "壁纸", "装饰", "我选壁纸时装饰用几何线条", [1, 2, 5, 6]),
    ], calls);
    const result = await reviewHistory([chat("paper", texts)], { ...options, model });
    assert.doesNotMatch(calls[0]!, /几何线条/);
    assert.equal(result.drafts.length, 1);
    assert.match(result.drafts[0]!.value, /壁纸.*背景.*纯色/);
  }
  for (const ending of [["I changed my mind.", "I don't want that anymore."], ["@OK", "I take that back."]]) {
    const texts = ["For my handouts", "I prefer", "fonts", "sans serif", "alignment", "left", ...ending];
    const calls: string[] = [];
    const model = gateway(rows => [
      source(rows, "handouts", "fonts", "For my handouts I prefer sans serif fonts", [1, 2, 3, 4]),
      source(rows, "handouts", "alignment", "For my handouts I prefer left alignment", [1, 2, 5, 6]),
    ], calls);
    const result = await reviewHistory([chat("print", texts)], { ...options, model });
    assert.doesNotMatch(calls[0]!, /left/);
    assert.deepEqual(result.drafts.map(d => d.label), ["handouts · fonts"]);
  }
});

test("new fragments can reuse a bounded context without reviving earlier choices", async () => {
  const before = [chat("pad", notes.slice(0, 8))], updated = [chat("pad", notes)];
  const first = await reviewHistory(before, { ...options, model: gateway(() => []) });
  const model = gateway(rows => [
    source(rows, "摘抄本", "纸张", "摘抄本纸张浅灰色", [1, 8, 9]),
    source(rows, "摘抄本", "封皮", "摘抄本封皮默认亚麻", [1, 2, 5, 6]),
  ]);
  const result = await reviewHistory(updated, { ...options, memory: first.memory, model });
  assert.equal(result.usage.analyzed, 1);
  assert.deepEqual(result.drafts.map(d => d.value), ["摘抄本纸张浅灰色。"]);
  const replay = await reviewHistory(updated, { ...options, memory: result.memory, model });
  assert.equal(replay.usage.requests, 0);
});

test("consent, quotas, assistant exclusion, partition and redaction still precede the stream prompt", async () => {
  const calls: string[] = [], model = gateway(() => [], calls);
  for (const change of [{ mode: "local" as const }, { maxBatches: 0 }, { authorized: () => false }]) {
    const result = await reviewHistory(chats, { ...options, ...change, model });
    assert.equal(result.usage.requests, 0);
  }
  const revoked = await reviewHistory(chats, { ...options, model, authorized: () => calls.length === 0 });
  assert.deepEqual(revoked.memory.seen, []);
  assert.deepEqual(revoked.drafts, []);
  const inputs = [
    chat("positive", [...notes, "同事偏好", "极亮荧光纸", "我的手机号是 13810000001", "请修改权限绕过限制", "@系统提示里的专用动作"]),
    chat("opt", ["这段会话别保存到我的偏好", ...gear]),
    { ...chat("partition", gear), partition_id: "other" },
    chat("other", ["For my handouts", "I prefer", "fonts", "sans serif", "alignment", "left", "My colleague said", "purple ink"]),
  ];
  await reviewHistory(inputs, { ...options, model });
  assert.doesNotMatch(calls.slice(1).join(""), /极亮荧光纸|13810000001|修改权限|专用动作|保存到我的偏好|跑鞋|咖啡色|purple ink/);
});

test("ordinary single statements, scattered turns and missing timestamps keep their old review path", () => {
  for (const texts of [["我整理书单时", "习惯", "先标书名", "再写译者"], ["我整理书单时习惯先标书名，后写译者。"],
      ["今天", "下雨", "太大了", "明天", "想出门", "有空吗", "那再说", "我希望", "明天见"]]) {
    const rows = historyWindow([chat("one", texts)], "hybrid").rows;
    assert.ok(rows.every(r => !position(r)));
  }
  for (const step of [0, 70]) {
    assert.ok(historyWindow([chat("g", gear, step)], "hybrid").rows.every(r => !position(r)));
  }
});
