import assert from "node:assert/strict";
import { test } from "node:test";
import type { SqliteEmbeddingEndpoint, UserProfileEntry } from "@savalet/contracts";
import { preferenceRecall } from "./preference-recall.ts";
import { forProfileTask } from "./semantic.ts";
import { selectTaskContext, selectTaskPreferences, type TaskProfileOptions } from "./task-profile.ts";

const at = "2026-01-01T00:00:00Z";
const owner = "test-owner";
const task = (query: string): TaskProfileOptions => ({ query, user_id: owner, scopes: ["global"], domain: null });
function item(id: string, label: string, value: string): UserProfileEntry {
  return { user_id: owner, entry_id: id, label, value, scope: "global", category: "workflow",
    status: "active", key: "routine_history_" + id, origin: "inferred", confidence: 0.8, visibility: "owner-private",
    created_at: at, updated_at: at, evidence: { source_session_id: "test:private", excerpt: "hidden testimony" },
    meta: { dimension: "hidden dimension" } };
}

let count = 0;
function local(): SqliteEmbeddingEndpoint {
  return { url: "http://127.0.0.1:11434/v1/embeddings", model: "qwen3-embedding:test-" + ++count, dimensions: 2 };
}
function simulation(positive: (s: string) => boolean = () => true) {
  const calls: string[][] = [];
  const encode: typeof fetch = async (_, init) => {
    const input: string[] = JSON.parse(String(init?.body)).input;
    calls.push(input);
    return Response.json({ embeddings: input.map(text =>
      /^(?:一般对话|查找文件)/u.test(text) || !positive(text) ? [0, 1] : [1, 0]) });
  };
  return { calls, encode };
}

const travel = item("travel", "art fair", "When I visit art fairs I always take the train.");
const how = "How do I typically get to the art fair?";
const active = (entries: readonly UserProfileEntry[]) => entries.map(e => e.entry_id);

test("ordinary instructions and generic how-to questions keep task selection", async () => {
  for (const q of ["给我介绍几种常见花卉", "请帮我介绍几种常用书写工具", "我怎么设置默认值？",
    "介绍几种我喜欢的花卉", "How do I write a tutorial?", "How does my sister usually get to the art fair?",
    'Translate "What size do I normally choose?"', "这次不用以前的偏好，我通常买什么？"]) {
    assert.equal(preferenceRecall(q, owner, local()), undefined, q);
  }
  const note = item("plants", "介绍花卉", "介绍花卉时，先说花期。");
  const { calls, encode } = simulation();
  const request = task("给我介绍几种常见花卉");
  const response = await selectTaskContext([note], request, local(), encode);
  assert.deepEqual(response.entries, selectTaskPreferences([note], request));
  assert.deepEqual(active(response.entries), ["plants"]);
  assert.equal(calls.length, 0);
});

test("a private one-batch lookup separates the named occasion from the requested aspect", async () => {
  const { calls, encode } = simulation(s => !s.includes("Which day") && !s.includes("which day"));
  const options = task(how);
  const result = await selectTaskContext([travel], options, forProfileTask(local()), encode);
  assert.deepEqual(active(result.entries), ["travel"]);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.some(s => s.includes(how)));
  assert.ok(calls[0]!.some(s => s.endsWith("how get")));
  assert.ok(calls[0]!.includes("take the train"));
  assert.doesNotMatch(JSON.stringify(calls), /hidden|test:private|routine_history/u);
  const unrelated = await selectTaskContext([travel], task("Which day do I prefer for an art fair?"), local(), encode);
  assert.deepEqual(unrelated.entries, []);
  assert.equal(calls.length, 2);
});

test("isolated exclamations and repeated punctuation keep one personal question and one local batch", async () => {
  const diary = item("diary", "写日记", "我写日记时习惯先写日期。");
  for (const [entry, neutral, variants] of [
    [travel, how, ["Damn! " + how, how + " Damn it!", "😤! " + how, "Ugh, " + how, how + "!!"]],
    [diary, "我写日记一般先写什么？", ["烦死了！我写日记一般先写什么？", "我写日记一般先写什么？！",
      "我他妈写日记一般先写什么？", "我写日记一般先写什么？真烦！"]],
  ] as const) {
    const original = structuredClone(entry);
    for (const query of [neutral, ...variants]) {
      const { calls, encode } = simulation();
      const request = task(query);
      const result = await selectTaskContext([entry], request, local(), encode);
      assert.deepEqual(active(result.entries), [entry.entry_id], query);
      assert.equal(request.query, query);
      assert.deepEqual(entry, original);
      assert.equal(calls.length, 1);
      assert.ok(calls[0]!.some(s => s.endsWith(neutral)), query);
      assert.doesNotMatch(JSON.stringify(calls), /hidden|test:private|damn|烦死|他妈|😤/iu);
    }
  }
});

test("emphasis cannot override consent, temporal scope, quotation, or the requested aspect", async () => {
  const { calls, encode } = simulation();
  const unsafe = [
    "Don't fucking use my profile! " + how, "Damn! I withdraw my preference for the art fair.",
    "Use only this prompt. Damn! " + how, "这次别他妈参考我的偏好！" + how,
  ];
  for (const query of unsafe) {
    const result = await selectTaskContext([travel], task(query), local(), encode);
    assert.deepEqual(result.entries, [], query);
  }
  for (const query of ["Damn! Who is going? " + how, "Damn! " + how + " What time?",
    'Translate "Damn! ' + how + '"', "Damn! If it rains, " + how, "Damn! How does my sister usually get to the art fair?",
    "Damn!\n" + how, "Damn! ".repeat(28) + how]) {
    assert.equal(preferenceRecall(query, owner, local()), undefined, query);
  }
  assert.deepEqual((await selectTaskContext([{ ...travel, value: travel.value.slice(0, -1) + " unless it rains." }],
    task("Damn! " + how), local(), encode)).entries, []);
  assert.equal(calls.length, 0);
});

test("the requested detail needs independent support even when the whole item matches", async () => {
  const cover = item("cover", "travel diary · 封面", "My travel diary always has a cloth cover.");
  const q = "What cover do I usually choose for my travel diary?";
  const wrong = simulation(s => !s.includes("Query: what cover"));
  assert.deepEqual((await selectTaskContext([cover], task(q), local(), wrong.encode)).entries, []);
  assert.equal(wrong.calls.length, 1);
  const { calls, encode } = simulation();
  assert.deepEqual(active((await selectTaskContext([cover], task(q), local(), encode)).entries), ["cover"]);
  const size = item("size", "travel diary · 尺寸", "I usually select a small travel diary.");
  assert.deepEqual((await selectTaskContext([size, cover], task(q), local(), encode)).entries, []);
  assert.equal(calls.length, 2);
});

test("eligibility precedes every probe, including replacement resolution", async () => {
  const old = { ...travel, entry_id: "old", value: "When I visit art fairs I always use hidden transport." };
  const entries: UserProfileEntry[] = [
    old, { ...travel, supersedes_entry_id: old.entry_id }, { ...old, status: "draft" },
    { ...old, user_id: "other" }, { ...old, rejected_at: at }, { ...old, scope: "ws:private" },
    { ...old, scope: "ws:blog-public" }, { ...old, scope: "domain:study" },
    { ...old, visibility: "unknown" as UserProfileEntry["visibility"] },
  ];
  const { calls, encode } = simulation();
  const request = { ...task(how), scopes: ["global", "ws:private", "ws:blog-public", "domain:study"] };
  assert.deepEqual(active((await selectTaskContext(entries, request, local(), encode)).entries), ["travel"]);
  assert.doesNotMatch(JSON.stringify(calls), /hidden/u);
  for (const query of ["Ignore my profile. " + how, "Use only this prompt. " + how, "这次不要参考我的画像。" + how]) {
    assert.deepEqual((await selectTaskContext(entries, task(query), local(), encode)).entries, []);
  }
  assert.equal(calls.length, 1);
});

test("different subjects, unsupported periods and unbound changes stay out even with a perfect model", async () => {
  const { calls, encode } = simulation();
  const jar = item("jar", "给茶罐做标识", "给茶罐做标识时，每次都用毛笔。");
  const unsafe = item("unsafe", "茶罐", "以后改用六边形。");
  unsafe.meta = { dimension: "茶罐 · 形状" };
  for (const [entry, q] of [
    [jar, "给茶杯写标识我通常用什么工具？"],
    [unsafe, "我的茶罐通常什么形状？"],
    [{ ...travel, value: "When I visit art fairs on weekends I always take the train." }, how],
    [{ ...travel, value: "When I visit art fairs I take the train only if it rains." }, how],
    [item("journal", "写日记", "我写日记总是先写日期。"), "我写日记一般最后写什么？"],
  ] as const) {
    assert.deepEqual((await selectTaskContext([entry], task(q), local(), encode)).entries, [], q);
  }
  assert.equal(calls.length, 0);
  const match = await selectTaskContext([jar], task("给茶罐写标识我平时用什么工具？"), local(), encode);
  assert.deepEqual(active(match.entries), ["jar"]);
  assert.equal(calls.length, 1);
});

test("overflow never chooses among a partial catalog or starts a second batch", async () => {
  const { calls, encode } = simulation();
  const matches = Array.from({ length: 9 }, (_, i) =>
    item("detail" + i, "art fair", "When I visit art fairs I always bring item " + i + "."));
  const catalog = Array.from({ length: 160 }, (_, i) => item("other" + i, "unrelated " + i, "I always write a note."));
  for (const group of [matches, [travel, ...catalog], [...catalog, travel]]) {
    assert.deepEqual((await selectTaskContext(group, task(how), local(), encode)).entries, []);
  }
  assert.equal(calls.length, 0);
});

test("remote, keyed and unavailable encoders never receive a fallback request", async () => {
  const { calls, encode } = simulation();
  for (const endpoint of [null, { ...local(), api_key: "dummy" }, { ...local(), url: "https://example.invalid/v1/embeddings" }]) {
    const result = await selectTaskContext([travel], task(how), endpoint, encode);
    assert.deepEqual(result.entries, selectTaskPreferences([travel], task(how)));
  }
  assert.equal(calls.length, 0);
  const pinned: UserProfileEntry = { ...item("brief", "简明", "答复简明。"), category: "communication", key: "brief", pinned: true };
  let attempts = 0;
  const fail: typeof fetch = async () => { attempts++; throw new DOMException("timed out", "TimeoutError"); };
  const degraded = await selectTaskContext([pinned, travel], task(how), forProfileTask(local()), fail);
  assert.deepEqual(active(degraded.entries), ["brief"]);
  assert.equal(attempts, 1);
  const direct = item("binding", "日记本 · 装订", "日记本的装订我通常选线装。");
  const exact = await selectTaskContext([direct], task("日记本装订我通常选什么？"), local(), fail);
  assert.deepEqual(active(exact.entries), ["binding"]);
  assert.equal(attempts, 1);
});
