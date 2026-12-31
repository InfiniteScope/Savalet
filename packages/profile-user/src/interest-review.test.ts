import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { confirmedInterestTopics, createUserProfileService, externalHistorySuggestions } from "./index.ts";

const ctx: RequestContext = {
  request_id: "review", session_id: "personal", message: "", received_at: new Date().toISOString(),
  viewer: { role: "owner", user_id: "local_owner", visible_scopes: ["blog-public"] },
  location: { kind: "local", workspace_id: "" },
};
const input = [
  "请推荐几本关于民俗学的书。",
  "我又收藏了几篇民俗学的文章。",
  "我喜欢看独立电影。",
].map((text, i) => ({ session_id: "chat-" + i, title: "", turns: [{ role: "user" as const, text }] }));

for (const external of [false, true]) test((external ? "external" : "desktop") +
  " interests survive review and reload, with exact source, subject and corroboration", async t => {
  const root = await mkdtemp(join(tmpdir(), "interest-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reopen = () => createUserProfileService({ storage_path: join(root, "profile.json") });
  const service = reopen();
  if (external) {
    const drafts = externalHistorySuggestions(input).map(item => ({
      ...item, user_id: ctx.viewer.user_id, origin: "inferred" as const, source_session_id: "agent:codex",
      excerpt: "本机对话 · " + item.excerpt,
    }));
    await service.proposeFromLocalHistory!({ ...ctx, session_id: "mcp:local-history" }, drafts, () => true);
  } else {
    await service.synthesizeFromKnowledge!(ctx, [], { mode: "programmatic", conversations_only: true, conversations: input });
  }
  const load = async () => (await reopen().listEntries(ctx)).filter(e => e.category === "interest");
  const pending = await load();
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.flatMap(e => confirmedInterestTopics(e)), []);
  for (const draft of pending) await service.reviewDraft(ctx, draft.entry_id, "active");
  const entries = await load();
  assert.deepEqual(entries.flatMap(e => confirmedInterestTopics(e)).sort(), ["民俗学", "独立电影"]);
  for (const entry of entries) {
    const { evidence } = entry;
    for (const changed of [
      { scope: "ws:private" }, { value: entry.value.replace(/民俗学|独立电影/u, "摄影") },
      { key: "interest_recent_000000000000" }, { status: "rejected" as const },
      { evidence: { ...evidence, excerpt: "其他来源" } },
    ]) assert.deepEqual(confirmedInterestTopics({ ...entry, ...changed }), []);
    if (external || entry.label === "反复探索") {
      assert.deepEqual(confirmedInterestTopics({ ...entry, evidence: { ...evidence, source_session_id: "agent:unknown" } }), []);
    }
    if (entry.label === "反复探索") {
      assert.deepEqual(confirmedInterestTopics({ ...entry, observation_count: 1 }), []);
      if (!external) assert.deepEqual(confirmedInterestTopics({ ...entry, session_ids: ["a", "a"] }), []);
      assert.deepEqual(confirmedInterestTopics(entry, Date.now() + 31 * 86_400_000), []);
    }
  }
});
