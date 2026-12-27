import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { SqliteEmbeddingEndpoint } from "@savalet/contracts";
import type { LlmGateway } from "@savalet/llm-gateway";
import { reviewHistory, type ReviewOptions, type ReviewStats } from "./history-review.ts";

const words = [
  "整理候选讲师，按评分从高到低排列。",
  "把候选书单按评分从高到低排列。",
  "列出候选餐馆，请按评分从高到低排列。",
];
const session = (id: string, text: string) => ({
  session_id: "private-id-" + id,
  title: "private-title",
  turns: [{ role: "user" as const, text }],
});
const history = words.map((text, i) => session(String(i), text));
const method = { topic: "整理候选", axis: "排序方式", method: "按评分从高到低排列" };
const endpoint = { url: "http://127.0.0.1:11434/v1/embeddings", model: "fixture", dimensions: 2 };

type Wire = { input: string[]; dimensions?: number; model: string };
function fixture(t: TestContext) {
  const posts: { url: string; body: Wire; redirect?: RequestRedirect; signal?: AbortSignal | null }[] = [];
  const calls: { grouped: boolean; payload: string; fast: boolean; noTools: boolean }[] = [];
  const charges: ReviewStats[] = [];
  const state = {
    endpoint: { ...endpoint } as SqliteEmbeddingEndpoint | null,
    allowed: true,
    ordinary: JSON.stringify({ rules: [] }),
    grouped: JSON.stringify(method),
    respond: (_index: number): Response | undefined => undefined,
    afterGroup: () => {},
  };
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const body: Wire = JSON.parse(String(init.body));
    posts.push({ url: String(url), body, redirect: init.redirect, signal: init.signal });
    return state.respond(posts.length) ?? Response.json({
      data: body.input.map((_, index) => ({ index, embedding: [.8, .2] })),
    });
  });
  const model: LlmGateway = {
    async generate(input, budget, opts) {
      const grouped = input.dynamic_suffix.at(-1) === "/no_think";
      calls.push({ grouped, payload: input.dynamic_suffix.join(""), fast: budget.model_tier === "fast",
        noTools: budget.max_steps === 0 && !opts?.tools && opts?.disable_thinking === true });
      if (grouped) state.afterGroup();
      return {
        text: grouped ? state.grouped : state.ordinary,
        usage: { model_calls: 1, model_tier: "fast", input_tokens: 11, output_tokens: 4, cached_tokens: 0, latency_ms: 1 },
      };
    },
  };
  const review = (options: Partial<ReviewOptions> = {}, sessions = history) => reviewHistory(sessions, {
    mode: "deep", model, behaviorEmbedding: () => state.endpoint, authorized: () => state.allowed,
    onUsage: cost => charges.push(cost), ...options,
  });
  return { review, posts, calls, charges, state };
}

test("local mode, missing consent, missing model and no usable budget do not start a semantic pass", async t => {
  const { review, posts, calls, state } = fixture(t);
  await review({ mode: "local" });
  await review({ authorized: () => false });
  await review({ signal: AbortSignal.abort() });
  await review({ model: undefined });
  await review({ maxBatches: 0 });
  assert.equal(calls.length, 0);
  const one = await review({ maxBatches: 1 });
  assert.equal(one.usage.requests, 1);
  assert.equal(one.usage.analyzed, words.length);
  assert.equal(posts.length, 0);
  state.ordinary = "unparseable";
  const failed = await review();
  assert.equal(failed.error, "invalid");
  assert.deepEqual(failed.memory.seen, []);
  assert.equal(failed.memory.behavior?.length, 0);
  assert.ok(calls.every(c => !c.grouped));
  assert.equal(posts.length, 1);
});

for (const mode of ["hybrid", "deep"] as const) {
  test(mode + " reviews independent sessions once and never persists the model prompt or source text", async t => {
    const { review, calls, charges, posts } = fixture(t);
    const sessions = [...history, session("repeat", words[0]!), session("blocked", "请按评分排序，但不要记住这段对话。"),
      { ...session("partition", "整理候选餐厅，按评分从高到低排列。"), partition_id: "private" }];
    const first = await review({ mode }, sessions);
    assert.equal(first.error, undefined);
    assert.equal(first.drafts.length, 1);
    assert.equal(first.drafts[0]?.observation_count, 3);
    assert.equal(calls.filter(c => c.grouped).length, 1);
    assert.ok(calls.every(c => c.fast && c.noTools));
    assert.equal(posts.length, 1);
    const { url, body, redirect } = posts[0]!;
    assert.equal(url, endpoint.url);
    assert.equal(redirect, "error");
    assert.equal(body.input.length, new Set(body.input).size);
    assert.ok(words.every(w => body.input.includes(w)));
    assert.doesNotMatch(JSON.stringify([calls, posts]), /private-|餐厅|不要记住/);
    assert.equal(first.usage.requests, calls.length);
    assert.equal(first.usage.analyzed, words.length);
    assert.equal(first.usage.input_tokens, calls.length * 11);
    assert.equal(first.usage.output_tokens, calls.length * 4);
    assert.equal(charges.length, calls.length);
    assert.equal(charges.at(-1)?.analyzed, 0);
    assert.doesNotMatch(JSON.stringify(first.memory), /private-|候选|评分|fixture|127\.0\.0\.1/);
    const before = structuredClone(first.memory);
    const replay = await review({ mode, memory: first.memory }, sessions);
    assert.deepEqual(first.memory, before);
    assert.deepEqual(replay.drafts, []);
    assert.equal(replay.usage.requests, 0);
    assert.equal(posts.length, 1);
    assert.equal(calls.length, first.usage.requests);
  });
}

test("a new session can corroborate an older witness without charging its first review twice", async t => {
  const { review, calls, posts } = fixture(t);
  const first = await review({}, history.slice(0, 1));
  assert.equal(first.usage.analyzed, 1);
  assert.equal(posts.length, 0);
  const second = await review({ memory: first.memory });
  assert.equal(second.usage.analyzed, 2);
  assert.equal(second.drafts[0]?.observation_count, 3);
  assert.equal(posts.length, 1);
  assert.equal(calls.filter(c => c.grouped).length, 1);
});

test("rows accepted on the first pass are not reused for another behavioral proposal", async t => {
  const { review, state, posts, calls } = fixture(t);
  state.ordinary = JSON.stringify({ rules: [{
    topic: method.topic, axis: method.axis, kind: "repeat", value: method.topic + "时，" + method.method,
    cite: Object.fromEntries(words.map((w, i) => ["m" + (i + 1), w])),
  }] });
  const result = await review();
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0]?.observation_count, 3);
  // The in-memory vectors predate the answer, but cannot supply a
  // second draft or long-term votes without reliable timestamps.
  assert.equal(posts.length, 1);
  assert.equal(result.memory.behavior?.length, 0);
  assert.ok(calls.every(c => !c.grouped));
});

test("disabled, remote or credentialed embedding endpoints never receive review inputs", async t => {
  const { review, state, posts, calls } = fixture(t);
  for (const config of [null, { ...endpoint, url: "https://example.invalid/v1/embeddings" },
    { ...endpoint, api_key: "not-an-embedding-key" }, { ...endpoint, url: endpoint.url + "?token=blocked" }]) {
    state.endpoint = config;
    assert.equal((await review()).usage.analyzed, words.length);
  }
  assert.ok(calls.every(c => !c.grouped));
  assert.equal(posts.length, 0);
});

test("native dimension fallback shares the original timeout and does not repeat a generation", async t => {
  const { review, state, posts, calls } = fixture(t);
  state.respond = n => n === 1 ? new Response("unsupported dimensions", { status: 422 }) : undefined;
  const result = await review();
  assert.equal(result.drafts.length, 1);
  assert.equal(posts.length, 2);
  assert.equal(posts[0]!.body.dimensions, 2);
  assert.equal(posts[1]!.body.dimensions, undefined);
  assert.deepEqual(posts[0]!.body.input, posts[1]!.body.input);
  assert.ok(posts[0]!.signal);
  assert.equal(posts[0]!.signal, posts[1]!.signal);
  assert.equal(calls.filter(c => c.grouped).length, 1);
});

for (const change of ["revoked consent", "disabled vectors", "a new endpoint", "an in-place change", "cancellation"] as const) {
  test("a dimension retry is suppressed after " + change, async t => {
    const { review, state, posts, calls } = fixture(t);
    const controller = new AbortController();
    state.respond = () => {
      if (change === "revoked consent") state.allowed = false;
      if (change === "disabled vectors") state.endpoint = null;
      if (change === "a new endpoint") state.endpoint = { ...endpoint, model: "other" };
      if (change === "an in-place change") state.endpoint!.url = "http://localhost:6000/v1/embeddings";
      if (change === "cancellation") controller.abort();
      return new Response("unsupported dimensions", { status: 400 });
    };
    const result = await review({ signal: controller.signal });
    assert.deepEqual(result.drafts, []);
    assert.equal(posts.length, 1);
    assert.ok(calls.every(c => !c.grouped));
    assert.equal(result.memory.observations.length, 0);
  });
}

for (const change of ["in-place model change", "disablement", "revocation", "cancellation"] as const) {
  test("discard pending proposals but account for generation after " + change, async t => {
    const { review, calls, charges, state } = fixture(t);
    const controller = new AbortController();
    state.afterGroup = () => {
      if (change === "in-place model change") state.endpoint!.model = "another-vector-model";
      if (change === "disablement") state.endpoint = null;
      if (change === "revocation") state.allowed = false;
      if (change === "cancellation") controller.abort();
    };
    const result = await review({ signal: controller.signal });
    assert.equal(calls.filter(c => c.grouped).length, 1);
    assert.equal(result.usage.requests, charges.length);
    assert.equal(result.usage.output_tokens, calls.length * 4);
    assert.deepEqual(result.memory.observations, []);
    assert.deepEqual(result.drafts, []);
  });
}

test("a vector service failure never escalates into another provider or resets first-pass cursors", async t => {
  const { review, state, posts, calls } = fixture(t);
  for (const response of [new Response("insufficient_quota", { status: 400 }), new Response("", { status: 503 }),
    Response.json({ data: [{ index: 0, embedding: [1, 0] }] })]) {
    const count = posts.length;
    state.respond = () => response;
    const first = await review();
    assert.equal(first.usage.analyzed, words.length);
    assert.equal(first.error, undefined);
    assert.deepEqual(first.drafts, []);
    assert.equal(posts.length, count + 1);
    assert.equal((await review({ memory: first.memory })).usage.requests, 0);
    assert.equal(posts.length, count + 1);
  }
  assert.ok(calls.every(c => !c.grouped));
});

test("locally proven groups survive unrelated neighbours without paying for a duplicate generation", async t => {
  const { review, calls, posts } = fixture(t);
  const turns = ["介绍线性回归，50字以内", "用两句话讲讲地理大发现", "能否简短解释下隐马尔科夫模型",
    "介绍线性回归的实际应用场景"];
  const first = await review({}, turns.map((text,i) => session(String(i),text)));
  assert.equal(posts.length,1);
  assert.equal(first.drafts.length,1);
  assert.equal(first.drafts[0]?.observation_count,3);
  assert.ok(calls.every(c => !c.grouped));
  assert.equal(first.usage.requests,calls.length);
});

test("a model cannot promote an isolated instruction just by calling it a habit", async t => {
  const {review,state} = fixture(t);
  const task = "整理采购目录，按编号排序。";
  state.ordinary = JSON.stringify({rules:[{kind:"habit",topic:"整理采购目录",axis:"顺序",value:task,cite:{m1:task}}]});
  const only = await review({},[session("a",task)]);
  assert.equal(only.drafts.length,0);
});

test("an optional method can be recovered from separate assignments, never from incompatible alternatives", async t => {
  const {review,state} = fixture(t);
  state.grouped = "{}";
  const cases = ["整理纸张目录，按到货时间分组。", "整理纸杯目录，按到货时间分组。", "整理颜料目录，按到货时间分组。"];
  const run = (items: string[]) => review({},items.map((x,i)=>session(String(i),x)));
  const r = await run(cases);
  assert.equal(r.drafts.length,1);
  assert.match(r.drafts[0]!.value,/按到货时间分组/);
  assert.equal((await run([...cases.slice(0,2),"整理颜料目录，按交付地址分组。"])).drafts.length,0);
  assert.equal((await run([...cases.slice(0,2),"整理颜料目录，不要按到货时间分组。"])).drafts.length,0);
});

test("a one-off time restriction does not become a standing choice through a model label", async t => {
  const {review,state} = fixture(t);
  const text = "汇总航线数据，按航程排序，仅限上周。";
  state.ordinary = JSON.stringify({rules:[{kind:"habit",topic:"汇总航线数据",axis:"顺序",value:text,cite:{m1:text}}]});
  assert.equal((await review({},[session("flight",text)])).drafts.length,0);
});

test("resumable scans leave a normal batch pending rather than marking an entire backlog seen", async t => {
  const { review, posts } = fixture(t);
  const large = Array.from({length: 65}, (_, i) => session(String(i), "整理第" + i + "场的候选名单，按评分从高到低排列。"));
  const first = await review({}, large);
  assert.equal(first.error, "limited");
  assert(first.pending > 0);
  assert.equal(first.usage.analyzed + first.pending, large.length);
  assert(first.usage.requests <= 4);
  assert.equal(posts.length, 1);
  const rest = await review({ memory: first.memory }, large);
  assert.equal(rest.pending, 0);
  assert.equal(rest.usage.analyzed, first.pending);
  const once = await review({ maxBatches: 16 }, large);
  assert.equal(once.pending, 0);
  assert.equal(once.usage.analyzed, large.length);
});
