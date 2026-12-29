import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { RequestContext, UserProfileEntry } from "@savalet/contracts";
import { createUserProfileService, externalHistorySuggestions, prepareHistoryDrafts,
  type ConversationProfileSource, type UpsertProfileInput } from "./index.ts";
import { accumulate, type Accumulation } from "./behavior-ledger.ts";
import { historyDigest, historyWindow } from "./history-window.ts";
import { reviewHistory } from "./history-review.ts";

const owner: RequestContext = {
  request_id: "r", session_id: "mcp:local-history", message: "", received_at: "2026-01-01T01:00:00Z",
  location: { kind: "local", workspace_id: "" },
  viewer: { role: "owner", user_id: "u", visible_scopes: ["ws:test"] },
};
const initial = "我写导览时习惯先列路线。";
const withdrawn = ["写导览的偏好", "我收回"];
function history(...messages: string[]): ConversationProfileSource[] {
  return [{ session_id: "trip", history_identity: "b".repeat(64), title: "", turns: [initial, ...messages].map((text, index) =>
    ({ role: "user", text, created_at: new Date(Date.UTC(2026, 1, 1) + index * 1000).toISOString() })) }];
}

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "history-drafts-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const profile = createUserProfileService({ storage_path: join(directory, "profile.json") });
  const [item] = externalHistorySuggestions(history());
  assert.ok(item);
  const input: UpsertProfileInput = { ...item, source_session_id: "agent:codex", origin: "inferred", user_id: owner.viewer.user_id };
  const batch = prepareHistoryDrafts("codex", history(), [], () => true);
  batch.track(input, item, "a".repeat(64));
  const [draft] = await profile.proposeFromLocalHistory!(owner, [input], () => true, batch);
  assert.ok(draft);
  const receipts = batch.receipts([]);
  assert.equal(receipts.length, 1);
  return { profile, draft, receipts, input, submit: profile.proposeFromLocalHistory! };
}

test("withdrawing a history draft rechecks source, owner, authorization and original evidence under the lock", async t => {
  const { profile, draft, receipts, input, submit } = await fixture(t);
  const data = history(...withdrawn);
  const batch = prepareHistoryDrafts("codex", data, receipts, () => true);
  assert.equal(batch.reconsider.size, 1);
  await assert.rejects(submit({ ...owner, viewer: { ...owner.viewer, role: "guest" } }, [], () => true, batch));
  assert.throws(() => submit({ ...owner, session_id: "mcp:other" }, [], () => true, batch), { code: "SCOPE_FORBIDDEN" });
  assert.throws(() => submit(owner, [], () => true, { ...batch, withdraw: () => true }), { code: "SCOPE_FORBIDDEN" });
  await submit({ ...owner, viewer: { ...owner.viewer, user_id: "other" } }, [], () => true, batch);
  await submit(owner, [], () => false, batch);
  await submit(owner, [], () => true, prepareHistoryDrafts("codex", data, receipts, () => false));
  await submit(owner, [], () => true, prepareHistoryDrafts("opencode", data, receipts, () => true));
  await submit(owner, [], () => true, prepareHistoryDrafts("codex", [{ ...data[0]!, partition_id: "elsewhere" }], receipts, () => true));
  const edited = history(...withdrawn);
  edited[0]!.turns[0]!.text = initial.replace("路线", "亮点");
  await submit(owner, [], () => true, prepareHistoryDrafts("codex", edited, receipts, () => true));
  assert.deepEqual(await profile.listEntries(owner), [draft]);
  assert.equal(batch.withdrawn.size, 0);
  await submit(owner, [], () => true, batch);
  assert.deepEqual(await profile.listEntries(owner), []);
  assert.deepEqual(await profile.listTombstones!(owner), []);
  assert.equal((await submit(owner, [input], () => true)).length, 1);
  await submit(owner, [], () => true, batch);
  assert.equal((await profile.listEntries(owner)).length, 1);
});

test("withdrawing either of two activities from one turn leaves the other draft intact", async t => {
  for (const [separator, activity, discard] of [["；", "刺绣", 0], ["\n", "跳舞", 1]] as const) {
    const { profile, submit, draft } = await fixture(t);
    const data = history();
    data[0]!.turns[0]!.text = "我刺绣时习惯先选丝线" + separator + "我跳舞时习惯先热身。";
    const initial = prepareHistoryDrafts("codex", data, [], () => true);
    const inputs = externalHistorySuggestions(data).map((item, i) => {
      const input: UpsertProfileInput = { ...item, source_session_id: "agent:codex", origin: "inferred", user_id: "u" };
      initial.track(input, item, String(i));
      return input;
    });
    const entries = await submit(owner, inputs, () => true, initial);
    assert.equal(entries.length, 2);
    assert.ok(entries.every(entry => entry.status === "draft"));
    const receipts = initial.receipts([]);
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0]!.turn, receipts[1]!.turn);
    data[0]!.turns.push({ role: "user", text: "我收回" + activity + "的偏好。", created_at: "2026-02-01T00:00:04Z" });
    const next = prepareHistoryDrafts("codex", data, receipts, () => true);
    await submit(owner, [], () => true, next);
    assert.deepEqual([...next.withdrawn], [String(discard)]);
    assert.deepEqual(next.receipts(receipts), [receipts[1 - discard]]);
    assert.deepEqual(new Set(await profile.listEntries(owner)), new Set([draft, entries[1 - discard]]));
    assert.deepEqual(await profile.listTombstones!(owner), []);
  }
});

test("a whole chat refusal requires a current receipt, the original source and fresh approval", async t => {
  const { profile, draft, receipts, submit } = await fixture(t);
  const proof = new Set([receipts[0]!.turn]);
  const legacy = receipts.map(({generation, ...row}) => row);
  await submit(owner, [], () => true, prepareHistoryDrafts("codex", [], legacy, () => true, proof));
  await submit(owner, [], () => true, prepareHistoryDrafts("opencode", [], receipts, () => true, proof));
  await submit(owner, [], () => true, prepareHistoryDrafts("codex", [], receipts, () => false, proof));
  const batch = prepareHistoryDrafts("codex", [], receipts, () => true, proof);
  await submit(owner, [], () => false, batch);
  assert.deepEqual(await profile.listEntries(owner), [draft]);
  await submit(owner, [], () => true, batch);
  assert.deepEqual(await profile.listEntries(owner), []);
  assert.deepEqual(await profile.listTombstones!(owner), []);
});

test("a pending withdrawal cannot undo a concurrent edit, approval or permanent rejection", async t => {
  for (const action of ["edit", "pin", "active", "rejected"] as const) {
    const { profile, draft, receipts, submit } = await fixture(t);
    const batch = prepareHistoryDrafts("codex", history(...withdrawn), receipts, () => true);
    const refusal = prepareHistoryDrafts("codex", [], receipts, () => true, new Set([receipts[0]!.turn]));
    const expected = action === "edit" ? await profile.updateEntry!(owner, draft.entry_id, { label: "我的导览" })
      : action === "pin" ? await profile.updateEntry!(owner, draft.entry_id, { pinned: true })
      : await profile.reviewDraft(owner, draft.entry_id, action);
    await submit(owner, [], () => true, batch);
    await submit(owner, [], () => true, refusal);
    assert.deepEqual(await profile.listEntries(owner), [expected]);
    assert.equal(batch.withdrawn.size, 0);
    assert.equal(refusal.withdrawn.size, 0);
  }
});

test("a verified refusal by any original witness retires only the unchanged cross-chat draft", async t => {
  const start = Date.UTC(2026, 1, 1);
  for (const [kind, messages] of [
    ["behavior", ["整理茶叶订单，按交付日期分组。","整理木材订单，按交付日期分组。","整理文具订单，按交付日期分组。"]],
    ["variant", ["请设计秋季活动单，单独列出交通费用。","帮我编制冬季活动单，附上单独的交通费用。","制作春季活动单，分别列明交通费用。"]],
  ] as const) {
    const state: Accumulation = { memory: { behavior: [], observations: [], seen: [] }, now: start, drafts: [] };
    const proofs = messages.map((text, i) => {
      const session_id = "test-" + i;
      const generation = historyDigest("generation-" + i);
      state.now = start + i * 9 * 86400000;
      const { rows } = historyWindow([{ session_id, title: "", history_identity: generation,
        turns: [{ role: "user", created_at: new Date(state.now).toISOString(), text }] }], "deep");
      const vector = new Float32Array([1,0]);
      accumulate(state, { model: "demo", url: "http://localhost:11434/v1/embeddings", dimensions: 2 },
        rows, [vector, vector], new Set(rows));
      state.memory = JSON.parse(JSON.stringify(state.memory));
      return historyDigest(JSON.stringify([historyDigest(session_id), generation, state.now, text]));
    });
    const [item] = state.drafts;
    assert.ok(item?.key.startsWith("routine_" + kind + "_"));
    assert.ok(item);
    for (const action of [0, 1, 2, "edit", "active", "pin", "rejected"] as const) {
      const { profile, draft: other, submit } = await fixture(t);
      const input: UpsertProfileInput = { ...item, user_id: "u", origin: "inferred", source_session_id: "agent:codex" };
      const first = prepareHistoryDrafts("codex", [], [], () => true);
      first.track(input, item, "a".repeat(64));
      const [draft] = await submit(owner, [input], () => true, first);
      assert.ok(draft);
      const receipts = first.receipts([]);
      assert.deepEqual(new Set(receipts.map(r => r.turn)), new Set(proofs));
      assert.ok(receipts.every(r => r.routine && r.at === Date.parse(draft.created_at)));
      const proof = new Set([proofs[typeof action === "number" ? action : 0]!]);
      const batch = prepareHistoryDrafts("codex", [], receipts, () => true, proof);
      if (typeof action !== "number") {
        if (action === "pin") await profile.updateEntry!(owner, draft.entry_id, { pinned: true });
        else if (action === "edit") await profile.updateEntry!(owner, draft.entry_id, { label: "已编辑" });
        else await profile.reviewDraft(owner, draft.entry_id, action);
      }
      const before = await profile.listEntries(owner);
      for (const invalid of [
        prepareHistoryDrafts("codex", [], receipts, () => false, proof),
        prepareHistoryDrafts("opencode", [], receipts, () => true, proof),
        prepareHistoryDrafts("codex", [], receipts.map(({ generation, ...r }) => r), () => true, proof),
        prepareHistoryDrafts("codex", [], receipts, () => true, new Set(["other"])),
      ]) await submit(owner, [], () => true, invalid);
      assert.deepEqual(await profile.listEntries(owner), before);
      await submit(owner, [], () => true, batch);
      assert.deepEqual(await profile.listEntries(owner), typeof action === "number" ? [other] : before);
      assert.equal(batch.receipts(receipts).length, typeof action === "number" ? 0 : 3);
    }
  }
});

test("a multi-chat review binds only the independent source turns, and their refusal retires only untouched drafts", async t => {
  const messages = ["整理候选讲师，按评分从高到低排列。", "把候选书单按评分从高到低排列。", "列出候选餐馆，请按评分从高到低排列。"];
  const now = Date.UTC(2026, 2, 9);
  const data = messages.map((text, i) => ({
    session_id: "chat-" + i, title: "", history_identity: historyDigest("generation-" + i),
    turns: [{ role: "user" as const, text, created_at: new Date(now - 3000 + i * 1000).toISOString() }],
  }));
  const result = await reviewHistory(data, {
    mode: "deep", now, model: { async generate() {
      return {
        text: JSON.stringify({ rules: [{ topic: "整理候选", axis: "排序方式", kind: "repeat",
          value: "整理候选时，按评分从高到低排列",
          cite: Object.fromEntries(messages.map((m, i) => ["m" + (i + 1), m])) }] }),
        usage: { model_calls: 1, model_tier: "fast", input_tokens: 20, output_tokens: 5, cached_tokens: 0, latency_ms: 1 },
      };
    } },
  });
  assert.equal(result.drafts.length, 1);
  const item = result.drafts[0]!;
  assert.equal(item.observation_count, 3);
  for (const action of ["untouched", "edited", "active"]) {
    const { profile, submit, draft } = await fixture(t);
    const input: UpsertProfileInput = { ...item, user_id: "u", origin: "inferred", source_session_id: "agent:codex" };
    const batch = prepareHistoryDrafts("codex", data, [], () => true);
    batch.track(input, item, "c".repeat(64));
    const [newDraft] = await submit(owner, [input], () => true, batch);
    assert.ok(newDraft);
    const receipts = batch.receipts([]);
    assert.equal(receipts.length, 3);
    assert.doesNotMatch(JSON.stringify(receipts), /候选|评分|generation-|chat-/);
    if (action === "edited") await profile.updateEntry!(owner, newDraft.entry_id, { label: "改过的标题" });
    if (action === "active") await profile.reviewDraft(owner, newDraft.entry_id, "active");
    const before = await profile.listEntries(owner);
    const turn = receipts[1]!.turn;
    const refusal = prepareHistoryDrafts("codex", [], receipts, () => true, new Set([turn]));
    await submit(owner, [], () => true, refusal);
    assert.deepEqual(await profile.listEntries(owner), action === "untouched" ? [draft] : before);
    assert.equal(refusal.receipts(receipts).length, action === "untouched" ? 0 : 3);
  }
});

test("a shorter and longer method must identify the same source field before deduplication", async t => {
  const { submit } = await fixture(t);
  const data = history();
  data[0]!.turns[0]!.text = "我挑画册时，封面偏好墨绿，封底偏好墨绿，内页偏好米白。";
  const items = externalHistorySuggestions(data);
  assert.equal(items.length, 3);
  const make = (key: string, value: string): UpsertProfileInput => ({
    ...items[0]!, source_session_id: "agent:codex", origin: "inferred", user_id: owner.viewer.user_id,
    key, label: "挑画册", value: "挑画册时，" + value + "。",
  });
  const first = prepareHistoryDrafts("codex", data, [], () => true);
  const saved = [make("routine_front", "封面偏好墨绿"), make("routine_page", "米白")];
  saved.forEach((input, i) => first.track(input, items[i * 2]!, String(i)));
  const peers = await submit(owner, saved, () => true, first);
  assert.equal(peers.length, 2);
  const second = prepareHistoryDrafts("codex", data, first.receipts([]), () => true);
  function duplicate(value: string) {
    const candidate = make("routine_variant", value);
    second.track(candidate, items[0]!, "new");
    return second.redundant(candidate, "global", peers);
  }
  assert.equal(duplicate("内页偏好米白"), true);
  for (const value of ["封底偏好墨绿", "墨绿", "内页偏好米黄", "内页不喜欢米白", "内页仅在白天偏好米白", "内页偏好米白三次"]) {
    assert.equal(duplicate(value), false, value);
  }
});

test("only formatting variants of the same evidenced field are redundant", () => {
  const text = "我挑防潮袋时，图案偏好波点，材质偏好亚麻，包装偏好纸袋。";
  const at = "2026-02-01T00:00:00.000Z";
  const source = (session_id: string): ConversationProfileSource[] => [{ session_id, title: "",
    turns: [{ role: "user", text, created_at: at }] }];
  const items = externalHistorySuggestions(source("one"));
  assert.equal(items.length, 3);
  const first = prepareHistoryDrafts("codex", source("one"), [], () => true);
  const entries = items.map((item, i): UserProfileEntry => {
    const input: UpsertProfileInput = { ...item, user_id: "u", origin: "inferred", source_session_id: "agent:codex" };
    const entry: UserProfileEntry = { ...item, user_id: "u", entry_id: "e" + i, origin: "inferred", status: "draft",
      created_at: at, updated_at: at, evidence: { source_session_id: "agent:codex", excerpt: item.excerpt }, visibility: "owner-private" };
    first.track(input, item, String(i).repeat(64));
    first.inserted(input, entry);
    return entry;
  });
  const batch = prepareHistoryDrafts("codex", source("one"), first.receipts([]), () => true);
  const duplicate = (clause: string, peers = entries, origin = items[0]!) => {
    const input: UpsertProfileInput = { ...items[0]!, user_id: "u", origin: "inferred", source_session_id: "agent:codex",
      value: (clause.startsWith("我") ? clause : "挑防潮袋时，" + clause) + "。" };
    batch.track(input, origin, "e".repeat(64));
    return batch.redundant(input, input.scope, peers);
  };
  for (const equivalent of ["图案偏好的是波点呀", "图案，偏好的是波点", "图案：偏好波 点", "图案偏好波点、包装偏好的是纸袋",
      "我挑防潮袋图案偏好波点"]) {
    assert.equal(duplicate(equivalent), true, equivalent);
  }
  for (const distinct of ["材质偏好波点", "图案不偏好波点", "图案偏好波点，除非下雨", "图案偏好灰色",
      "图案偏好白色、材质偏好亚麻", "图案偏好两种波点", "图案只在春天偏好波点", "我挑防潮袋图案不偏好波点",
      "我挑防潮袋图案偏好波点，雨季除外", "我挑防潮袋包装偏好波点", "我挑手袋图案偏好波点"]) {
    assert.equal(duplicate(distinct), false, distinct);
  }
  assert.equal(duplicate("图案偏好的是波点呀", entries.slice(1)), false);
  assert.equal(duplicate("图案偏好的是波点呀", entries, externalHistorySuggestions(source("two"))[0]!), false);
  assert.equal(duplicate("图案偏好的是波点呀", entries.map(d => ({ ...d, user_id: "v" }))), false);
});
