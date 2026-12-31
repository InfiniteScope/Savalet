import test from "node:test";
import assert from "node:assert/strict";
import type { LlmGateway } from "@savalet/llm-gateway";
import { confirmedInterestTopics, createUserProfileService, reviewHistory } from "./index.ts";
import type { RequestContext } from "@savalet/contracts";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

const text = "周末只要有空，我就扛着画板去河边水彩写生。";
const activity = { id: "m1", topic: "水彩写生", cue: "周末" };
function chat(user = text) {
  return { session_id: "one", title: "", turns: [{ role: "user" as const, text: user }] };
}
function gateway(item: unknown, calls: string[], onRequest?: () => void): LlmGateway {
  return { async generate(envelope) {
    calls.push(envelope.dynamic_suffix[0]!);
    onRequest?.();
    return { text: JSON.stringify({ rules: [], interests: [item, item] }),
      usage: { model_calls: 1, model_tier: "fast", input_tokens: 123, output_tokens: 45, cached_tokens: 0, latency_ms: 1 } };
  } };
}

for (const mode of ["hybrid", "deep"] as const) test(mode + " activity uses the same consented batch, exact evidence and a private cursor", async () => {
  const calls: string[] = [];
  const opts = { model: gateway(activity, calls), mode };
  const local = await reviewHistory([chat()], { ...opts, mode: "local" });
  assert.equal(local.usage.requests, 0);
  assert.deepEqual(calls, []);
  const res = await reviewHistory([chat()], opts);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /activity_check/);
  assert.equal(res.drafts.length, 1);
  const item = res.drafts[0]!;
  assert.equal(item.label, "持续投入");
  assert.equal(item.value, "近期反复投入的活动与「水彩写生」有关。");
  assert.doesNotMatch(JSON.stringify([res.memory, item]), /河边|画板/);
  assert.equal(res.usage.input_tokens, 123);
  assert.equal(res.usage.output_tokens, 45);
  assert.deepEqual((await reviewHistory([chat()], { ...opts, memory: res.memory })).drafts, []);
  assert.equal(calls.length, 1);
  const root = await mkdtemp(join(tmpdir(), "activity-review-"));
  try {
    const profile = createUserProfileService({ storage_path: join(root, "profile.json") });
    const ctx: RequestContext = {
      viewer: { role: "owner", user_id: "local_owner", visible_scopes: ["blog-public"] },
      location: { kind: "local", workspace_id: "" }, session_id: "mcp:local-history", request_id: "one",
      message: "", received_at: new Date().toISOString(),
    };
    await profile.proposeFromLocalHistory!(ctx, [{ ...item, user_id: ctx.viewer.user_id,
      origin: "inferred", source_session_id: "agent:codex", excerpt: "本机对话 · " + item.excerpt }], () => true);
    const [pending] = await profile.listEntries(ctx);
    assert.deepEqual(confirmedInterestTopics(pending!), []);
    await profile.reviewDraft(ctx, pending!.entry_id, "active");
    const [approved] = await profile.listEntries(ctx);
    assert.deepEqual(confirmedInterestTopics(approved!), ["水彩写生"]);
    assert.deepEqual(confirmedInterestTopics({ ...approved!, key: "different" }), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a model cannot invent an interest, delete a condition or move proof across messages", async () => {
  for (const changed of [
    { topic: "风景油画" }, { cue: "每周" }, { topic: "周末" }, { id: "m2" }, { cue: "河边" }, { topic: "" },
  ]) {
    const res = await reviewHistory([chat()], { mode: "deep", model: gateway({ ...activity, ...changed }, []) });
    assert.deepEqual(res.drafts, []);
  }
  for (const source of [
    [chat("我周末要交水彩写生作业。")], [chat("朋友说，我周末会去水彩写生。")],
    [chat("我周末只是去水彩写生这一次。")], [chat(text + " 不要记录。")],
    [chat(), { ...chat("我对水彩写生没有兴趣。"), session_id: "two" }],
    [{ ...chat(), partition_id: "secret" }], [{ ...chat(), updated_at: "2000-01-01T00:00:00Z" }],
  ]) {
    const res = await reviewHistory(source, { mode: "deep", model: gateway(activity, []) });
    assert.deepEqual(res.drafts.filter(item => item.category === "interest"), []);
  }
  let authorized = true;
  const res = await reviewHistory([chat()], { mode: "deep", model: gateway(activity, [], () => { authorized = false; }),
    authorized: () => authorized });
  assert.deepEqual(res.drafts, []);
});
