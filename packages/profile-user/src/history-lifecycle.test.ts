import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { createUserProfileService, externalHistorySuggestions, type ConversationProfileSource, type UpsertProfileInput } from "./index.ts";
import { bindHistoryChoice, prepareHistoryDrafts } from "./history-drafts.ts";
import { identifyHistoryTurn } from "./history-evidence.ts";
import { reviewHistory } from "./history-review.ts";

const owner: RequestContext = {
  request_id: "r", session_id: "mcp:local-history", message: "", received_at: "2026-01-01T01:00:00Z",
  location: { kind: "local", workspace_id: "" },
  viewer: { role: "owner", user_id: "u", visible_scopes: ["ws:test"] },
};
const review = { ...owner, session_id: "desktop" };
const first = "校对时报表的数字格式我偏好保留两位。";
const later = "今后校对时报表的数字格式偏好改成保留三位。";
const retract = "请撤销校对时报表的数字格式偏好。";
const field = "数字格式";
const topic = "报表";
function setup(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "profile-lifecycle-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const storage_path = join(path, "profile.json");
  // A new service for each operation also exercises cold start and IPC-like
  // object identity loss between incremental reader passes.
  const service = () => createUserProfileService({ storage_path });
  const draft = (n: number, text: string, value?: string, options: {
    key?: string; field?: string; topic?: string; allow?: boolean; canLearn?: boolean;
    client?: "codex" | "opencode"; role?: "user" | "assistant"; foreign?: boolean;
  } = {}) => {
    const client = options.client ?? "codex";
    const session: ConversationProfileSource = {
      title: "", session_id: "private-session-" + n, history_identity: "4".repeat(64),
      turns: [{ text, role: options.role ?? "user", created_at: new Date(Date.UTC(2025, 2, n)).toISOString() }],
    };
    const batch = prepareHistoryDrafts(client, [session], [], () => options.allow !== false);
    const inputs: UpsertProfileInput[] = [];
    if (value) {
      const turn = session.turns[0]!;
      const observed = { ...turn };
      identifyHistoryTurn(observed, options.foreign ? { ...session, session_id: "another" } : session, turn);
      const choice = { topic: options.topic ?? topic, field: options.field ?? field, value };
      const name = choice.topic + " · " + choice.field;
      const item = bindHistoryChoice({}, choice, observed);
      assert.equal(batch.hasHistoryChoice(item), true);
      const input: UpsertProfileInput = {
        key: options.key ?? "compact_91ac2f", label: name, value: name + "：" + value,
        user_id: owner.viewer.user_id, scope: "global", origin: "inferred",
        category: "workflow", source_session_id: "agent:" + client, excerpt: "本机对话 · 本人选择",
      };
      batch.track(input, item, "1".repeat(64));
      inputs.push(input);
    }
    return service().proposeFromLocalHistory!(owner, inputs, () => options.canLearn !== false, batch);
  };
  return { service, draft, raw: () => readFileSync(storage_path, "utf8") };
}

test("a later session can retract one dimension only, with no stale replay after restart", async t => {
  const { service, draft, raw } = setup(t);
  const [old] = await draft(2, first, "保留两位");
  assert.ok(old);
  const [other] = await draft(3, "报表的标题字体我偏好黑体。", "黑体", { key: "compact_8ff1", field: "标题字体" });
  assert.ok(other);
  for (const text of ["撤回这个偏好。", "是否撤销报表的数字格式偏好？", "今天报表的数字格式改成整数，默认不变。",
    "同事要求撤销报表的数字格式偏好。", "我不想撤销报表的数字格式偏好。", "撤销日报的数字格式偏好。"])
    await draft(5, text);
  await draft(5, retract, undefined, { role: "assistant" });
  await draft(5, retract, undefined, { allow: false });
  await draft(5, retract, undefined, { canLearn: false });
  await draft(5, retract, undefined, { client: "opencode" });
  assert.equal((await service().listEntries(owner)).length, 2);
  await draft(5, retract);
  assert.deepEqual(await service().listEntries(owner), [other]);
  assert.deepEqual(await draft(2, first, "保留两位"), []);
  assert.deepEqual(await draft(2, first, "保留两位", { key: "compact_ff12", field: "保留精度" }), []);
  assert.deepEqual(await draft(7, first, "保留两位", { foreign: true }), []);
  assert.equal((await draft(7, first, "保留两位")).length, 1);
  assert.equal(raw().includes("private-session"), false);
  assert.equal(raw().includes(retract), false);
  assert.deepEqual(await service().listTombstones!(owner), []);
});

test("active inference is suspended, never exported, and an owner can explicitly restore it", async t => {
  const { service, draft } = setup(t);
  const [old] = await draft(2, first, "保留两位");
  assert.ok(old);
  await service().reviewDraft(review, old.entry_id, "active");
  await draft(4, retract);
  assert.equal((await service().listEntries(owner, { status: "active" })).length, 0);
  assert.deepEqual(await service().listEntries(owner, { for_brief: true }), []);
  assert.match((await service().listEntries(review))[0]!.evidence.excerpt, /暂停/);
  assert.deepEqual((await service().exportProfile(owner, { include_drafts: true })).entries, []);
  await service().reviewDraft(review, old.entry_id, "active");
  await draft(4, retract);
  assert.equal((await service().exportProfile(owner, {})).entries[0]?.value, old.value);
  await draft(8, retract);
  assert.equal((await service().exportProfile(owner, {})).entries.length, 0);
});

test("successive corrections supersede an approved choice only after review, retaining its original key", async t => {
  const { service, draft } = setup(t);
  const [old] = await draft(2, first, "保留两位");
  assert.ok(old);
  await service().reviewDraft(review, old.entry_id, "active");
  const [correction] = await draft(4, later, "保留三位");
  assert.ok(correction);
  assert.equal(correction.status, "draft");
  assert.equal(correction.supersedes_entry_id, old.entry_id);
  assert.deepEqual((await service().exportProfile(owner, {})).entries, []);
  assert.deepEqual((await service().exportProfile(owner, { include_drafts: true })).entries, [correction]);
  await assert.rejects(service().reviewDraftsBatch!(review, [old.entry_id, correction.entry_id], "active"), { code: "INVALID_STATE" });
  const [updated] = await draft(7, later.replace("三", "四"), "保留四位");
  assert.ok(updated);
  assert.equal(updated.supersedes_entry_id, old.entry_id);
  assert.ok(!(await service().listEntries(owner)).some(e => e.entry_id === correction.entry_id));
  const active = await service().reviewDraft(review, updated.entry_id, "active");
  assert.equal(active.key, old.key);
  await draft(4, later, "保留三位");
  await draft(6, retract);
  assert.deepEqual(await service().listEntries(owner), [active]);
  await draft(8, retract);
  assert.deepEqual((await service().exportProfile(owner, {})).entries, []);
  await service().reviewDraft(review, active.entry_id, "active");
  assert.equal((await service().exportProfile(owner, {})).entries[0]?.value, active.value);
});

test("a reworded axis can refer to the old value, but ambiguous or temporary mentions cannot", async t => {
  const { service, draft } = setup(t);
  const [old] = await draft(1, first, "保留两位");
  assert.ok(old);
  await service().reviewDraft(review, old.entry_id, "active");
  await draft(2, "今后报表数字格式默认保留两位。");
  await draft(3, "报表的数字格式暂时换成整数，这一次用临时默认值。");
  await draft(4, "请撤销报表标题字体偏好，数字格式保留两位。");
  assert.equal((await service().exportProfile(owner, {})).entries.length, 1);
  const change = "今后报表的小数位默认从保留两位改成保留三位。";
  const [newChoice] = await draft(6, change); // local correction can precede a deferred model pass
  assert.equal((await service().exportProfile(owner, {})).entries.length, 0);
  assert.deepEqual(await draft(6, change, "保留三位", { field: "小数位", key: "compact_dc8c" }), []);
  assert.equal(newChoice?.supersedes_entry_id, old.entry_id);
  assert.equal((await service().reviewDraft(review, newChoice!.entry_id, "active")).key, old.key);
  assert.equal((await service().listEntries(owner)).length, 1);
});

test("the local extractor carries literal attributes into later withdrawal-only passes", async t => {
  const { service, draft } = setup(t);
  const data: ConversationProfileSource[] = [{ session_id: "A", title: "", turns: [
    { role: "user", text: "我拍人像时，镜头偏好定焦，构图偏好居中。", created_at: "2025-01-01T00:00:00Z" },
  ] }];
  const batch = prepareHistoryDrafts("codex", data, [], () => true);
  const inputs = externalHistorySuggestions(data).map(item => {
    const input: UpsertProfileInput = { ...item, source_session_id: "agent:codex", user_id: "u", origin: "inferred" };
    batch.track(input, item, item.key);
    return input;
  });
  assert.equal((await service().proposeFromLocalHistory!(owner, inputs, () => true, batch)).length, 2);
  await draft(1, "请撤销我拍人像的镜头偏好。");
  assert.deepEqual((await service().listEntries(owner)).map(e => e.label), ["拍人像 · 构图"]);
});

test("real window and compact review preserve the witness and whole-chat refusal receipt", async t => {
  const { service } = setup(t);
  const data: ConversationProfileSource[] = [{ session_id: "A", history_identity: "7".repeat(64), title: "", turns: [
    { role: "user", text: first, created_at: "2025-01-01T00:00:00Z" },
  ] }];
  const result = await reviewHistory(data, {
    mode: "deep", preferenceMode: "deep", model: { async generate() {
      return { text: JSON.stringify({ p: [[topic, field, "保留两位", [1]]] }),
        usage: { model_calls: 1, model_tier: "fast", input_tokens: 100, output_tokens: 20, cached_tokens: 0, latency_ms: 1 } };
    } },
  });
  const batch = prepareHistoryDrafts("codex", data, [], () => true);
  const item = result.drafts.find(d => d.key.startsWith("compact_"));
  assert.ok(item && batch.hasHistoryChoice(item));
  const input: UpsertProfileInput = { ...item, source_session_id: "agent:codex", user_id: "u", origin: "inferred" };
  batch.track(input, item, item.key);
  assert.equal((await service().proposeFromLocalHistory!(owner, [input], () => true, batch)).length, 1);
  const receipts = batch.receipts([]);
  assert.equal(receipts.length, 1);
  const refused = prepareHistoryDrafts("codex", [], receipts, () => true, new Set([receipts[0]!.turn]));
  await service().proposeFromLocalHistory!(owner, [], () => true, refused);
  assert.deepEqual(await service().listEntries(owner), []);
});

test("pin and manual edits are immune even to matching changes with fresh source evidence", async t => {
  for (const patch of [{ pinned: true }, { value: "手动调整" }, { promote_to_explicit: true }]) {
    const { service, draft } = setup(t);
    const [old] = await draft(2, first, "保留两位");
    assert.ok(old);
    await service().reviewDraft(review, old.entry_id, "active");
    const edited = await service().updateEntry!(review, old.entry_id, patch);
    await draft(4, later, "保留三位");
    await draft(7, retract);
    assert.deepEqual(await service().listEntries(owner), [edited]);
  }
});

test("adjacent authenticated evidence survives long gaps, not intervening users, edits or another source", async t => {
  const { service, draft } = setup(t);
  const [old] = await draft(1, first, "保留两位");
  assert.ok(old);
  await service().reviewDraft(review, old.entry_id, "active");
  const retry = async (opts: { intervening?: boolean; edit?: boolean; generation?: string; change?: string } = {}) => {
    const session: ConversationProfileSource = {
      title: "", session_id: "private-session-1", history_identity: opts.generation ?? "4".repeat(64),
      turns: [
        { role: "user", text: opts.edit ? first + "（改过）" : first, created_at: "2025-03-01T00:00:00Z" },
        { role: "assistant", text: "了解。", created_at: "2025-03-01T00:00:30Z" },
        { role: "user", text: opts.change ?? "等一下，刚才说的那条精度要求作废。", created_at: "2025-03-03T00:00:00Z" },
      ],
    };
    if (opts.intervening) session.turns.splice(2, 0, {
      role: "user", text: "把合同里的交付地点改成上海。", created_at: "2025-03-02T00:00:00Z",
    });
    const batch = prepareHistoryDrafts("codex", [session], [], () => true);
    return service().proposeFromLocalHistory!(owner, [], () => true, batch);
  };
  await retry({ generation: "9".repeat(64) });
  await retry({ edit: true });
  await retry({ intervening: true });
  await retry({ change: "同学把刚才那条精度要求撤销了。" });
  await retry({ change: "别把上条的精度要求删掉。" });
  await retry({ change: "仅这次改成不保留小数。" });
  assert.equal((await service().exportProfile(owner, {})).entries.length, 1);
  const [replacement] = await retry({ change: "我改主意了，上一条的精度改成保留三位。" });
  assert.equal(replacement?.supersedes_entry_id, old.entry_id);
  assert.equal(replacement?.status, "draft");
  assert.deepEqual(await service().listEntries(owner, { status: "active" }), []);
  await service().reviewDraft(review, old.entry_id, "active");
  assert.equal((await service().listEntries(owner)).length, 1);
  // A newer source statement re-establishes the chronology.
  await draft(4, first, "保留两位");
  const latest: ConversationProfileSource = {
    title: "", session_id: "private-session-4", history_identity: "4".repeat(64),
    turns: [
      { role: "user", text: first, created_at: "2025-03-04T00:00:00Z" },
      { role: "assistant", text: "好。", created_at: "2025-03-04T00:00:30Z" },
      { role: "user", text: "我想了想，还是换成保留一位吧，以后就用这个。",
        created_at: "2025-03-05T01:00:00Z" },
    ],
  };
  const audit: string[] = [];
  const update = prepareHistoryDrafts("codex", [latest], [], (_scope, action) => {
    audit.push(action ?? "withdraw_local_suggestion");
    return true;
  });
  const [implicit] = await service().proposeFromLocalHistory!(owner, [], () => true, update);
  assert.equal(implicit?.supersedes_entry_id, old.entry_id);
  assert.equal(implicit?.value, "报表 · 数字格式：保留一位");
  assert.deepEqual(audit, ["withdraw_local_suggestion", "local_suggestion"]);
});

test("a unique abbreviation may retire a choice but a shared subject cannot", async t => {
  const { service, draft } = setup(t);
  await draft(1, first, "保留两位");
  await draft(2, "报表标题字体我偏好黑体。", "黑体", { key: "compact_102a", field: "标题字体" });
  await draft(3, "请撤回以前报表的偏好。");
  assert.equal((await service().listEntries(owner)).length, 2);
  await draft(4, "我已经没有固定的字体了。");
  assert.deepEqual((await service().listEntries(owner)).map(e => e.label), ["报表 · 数字格式"]);
  await draft(5, "请把上次的格式选择撤掉。");
  assert.deepEqual(await service().listEntries(owner), []);
});

test("reviewing either side of a paired revision never leaves an orphaned replacement", async t => {
  const { service, draft } = setup(t);
  const [prior] = await draft(1, first, "保留两位");
  await service().reviewDraft(review, prior!.entry_id, "active");
  const [next] = await draft(2, later, "保留三位", { key: "compact_1d5c", field: "小数位数" });
  assert.equal(next?.supersedes_entry_id, prior?.entry_id);
  await service().reviewDraft(review, prior!.entry_id, "rejected");
  await service().reviewDraft(review, next!.entry_id, "active");
  assert.deepEqual((await service().exportProfile(owner, {})).entries.map(e => e.entry_id), [next!.entry_id]);
});
