import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { createUserProfileService, type KnowledgeProfileSource } from "./index.ts";

const ctx: RequestContext = {
  viewer: { role: "owner", user_id: "owner", visible_scopes: ["global", "ws:notes"] },
  request_id: "sample", session_id: "owner-chat", message: "", received_at: new Date().toISOString(), location: { kind: "local" },
};
const turns = (text: string, session_id: string) => ({ session_id, title: "", turns: [{ role: "user" as const, text }] });
const books: KnowledgeProfileSource = {
  workspace_id: "ws_notes", visibility: "ws:notes", workspace_name: "日记",
  file_count: 2, sample_files: ["三月.md", "四月.md"].map(file => ({ rel_path: "家庭园艺/" + file, mime: "text/markdown" })),
  excerpts: [],
};
const conversations = [turns("介绍一下家庭园艺", "a"), turns("讲讲陶瓷修复", "b"), turns("介绍一下陶瓷修复", "c")];

test("reviewing a topic moves only applicable, unprotected drafts and never activates them", async t => {
  const dir = await mkdtemp(join(tmpdir(), "scenario-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage_path = join(dir, "p.json");
  const service = createUserProfileService({ storage_path });
  const lookup = () => service.exportProfile(ctx, { scope_filter: ["global"], scenario_query: { text: "家庭园艺", fallback: null } });
  const store = (key: string, value: string, scope = "global", explicit = false) => service.upsertEntry(ctx, {
    user_id: "owner", category: "workflow", scope, key, value, excerpt: value,
    origin: explicit ? "explicit" : "inferred", source_session_id: "new", meta: { dimension: key },
  });
  const local = await store("local", "讨论家庭园艺时先列工具。");
  const workspace = await store("workspace", "家庭园艺需要拍照。", "ws:notes");
  const manual = await store("care", "家庭园艺时以周为单位。", "global", true);
  const all = await store("every", "所有回答包括家庭园艺都要简短。");
  await service.synthesizeFromKnowledge!(ctx, [books], { conversations });
  const list = await service.listScenarios!(ctx);
  const plants = list.find(item => item.label === "家庭园艺")!;
  const pots = list.find(item => item.label === "陶瓷修复")!;
  assert.deepEqual(plants.suggestion, { conversations: 1, documents: 2, drafts: 1 });
  assert.equal((await lookup()).matched_scenario, null);
  assert.ok(!JSON.stringify(await lookup()).includes(plants.scope));
  await assert.rejects(store("forged", "错误的范围", plants.scope), /场景已移除/);
  const other = { ...ctx, viewer: { ...ctx.viewer, user_id: "other" } };
  assert.deepEqual(await service.listScenarios!(other), []);
  await assert.rejects(service.manageScenario!(other, { action: "accept", scope: plants.scope }), /刷新/);
  await assert.rejects(service.manageScenario!(ctx, { action: "accept", scope: plants.scope, label: "全局通用" }));
  await service.manageScenario!(ctx, { action: "dismiss", scope: pots.scope });
  await service.manageScenario!(ctx, { action: "accept", scope: plants.scope, label: "阳台养护", keywords: ["家庭园艺"] });
  const reopened = createUserProfileService({ storage_path });
  const entries = await reopened.listEntries(ctx);
  const moved = entries.find(e => e.entry_id === local.entry_id)!;
  assert.equal(moved.scope, plants.scope);
  assert.equal(moved.status, "draft");
  assert.notEqual(moved.fingerprint, local.fingerprint);
  for (const saved of [manual, workspace, all]) {
    assert.equal(entries.find(e => e.entry_id === saved.entry_id)?.scope, saved.scope);
  }
  assert.equal((await lookup()).matched_scenario, null);
  await reopened.reviewDraft(ctx, moved.entry_id, "active");
  assert.equal((await lookup()).matched_scenario, plants.scope);
  await reopened.synthesizeFromKnowledge!(ctx, [books], { conversations });
  assert.deepEqual((await reopened.listScenarios!(ctx)).map(s => s.label), ["阳台养护"]);
  const stored = JSON.parse(await readFile(storage_path, "utf8")).scenario_learning;
  assert.ok(!JSON.stringify(stored).includes("陶瓷修复"));
  assert.deepEqual(stored.pending, []);
});

test("accepting a scene after reviewing its habit never proposes a second copy on rescan", async t => {
  const dir = await mkdtemp(join(tmpdir(), "scenario-reviewed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = createUserProfileService({ storage_path: join(dir, "profile.json") });
  const history = [turns("我家庭园艺时习惯先列工具。", "a"), turns("介绍一下家庭园艺", "b")];
  const scan = () => service.synthesizeFromKnowledge!(ctx, [], { conversations: history });
  await scan();
  const [habit] = await service.listEntries(ctx);
  await service.reviewDraft(ctx, habit!.entry_id, "active");
  const [suggestion] = await service.listScenarios!(ctx);
  assert.equal(suggestion?.suggestion?.drafts, 0);
  await service.manageScenario!(ctx, { action: "accept", scope: suggestion!.scope });
  assert.deepEqual(await scan(), []);
  assert.deepEqual((await service.listEntries(ctx)).map(e => [e.entry_id, e.status, e.scope]),
    [[habit!.entry_id, "active", "global"]]);
});

test("a chat-only pass can corroborate the last catalog, never a different user's or a revoked workspace", async t => {
  const dir = await mkdtemp(join(tmpdir(), "scenario-quick-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage_path = join(dir, "p.json");
  const service = createUserProfileService({ storage_path });
  const chat = { conversations: conversations.slice(0, 1), conversations_only: true };
  await service.synthesizeFromKnowledge!(ctx, [books]);
  assert.deepEqual(await service.listScenarios!(ctx), []);
  await service.synthesizeFromKnowledge!(ctx, [], { ...chat, canLearn: () => false });
  assert.deepEqual(await service.listScenarios!(ctx), []);
  for (const viewer of [{ ...ctx.viewer, user_id: "another" }, { ...ctx.viewer, visible_scopes: ["global"] }]) {
    await service.synthesizeFromKnowledge!({ ...ctx, viewer }, [], chat);
    assert.deepEqual(await service.listScenarios!({ ...ctx, viewer }), []);
  }
  await service.synthesizeFromKnowledge!(ctx, [], chat);
  const first = await service.listScenarios!(ctx);
  assert.equal(first[0]?.label, "家庭园艺");
  await service.synthesizeFromKnowledge!(ctx, [], chat);
  assert.deepEqual(await service.listScenarios!(ctx), first);
  const pending = JSON.parse(await readFile(storage_path, "utf8")).scenario_learning.pending;
  assert.doesNotMatch(JSON.stringify(pending), /三月|四月|介绍一下|ws_notes|日记/);
  await service.synthesizeFromKnowledge!(ctx, [{ ...books, visibility: "blog-public" }], { conversations: chat.conversations });
  assert.deepEqual(await service.listScenarios!(ctx), []);
  await service.synthesizeFromKnowledge!(ctx, [books], { conversations: chat.conversations });
  assert.equal((await service.listScenarios!(ctx)).length, 1);
  await service.synthesizeFromKnowledge!(ctx, [], { conversations: [], conversations_only: true });
  assert.equal((await service.listScenarios!(ctx)).length, 1);
  await service.synthesizeFromKnowledge!(ctx, [], { conversations: [] });
  await service.synthesizeFromKnowledge!(ctx, [], chat);
  assert.deepEqual(await service.listScenarios!(ctx), []);
});
