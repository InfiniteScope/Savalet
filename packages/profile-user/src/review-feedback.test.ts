import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { createUserProfileService, type UpsertProfileInput } from "./index.ts";

function owner(user = "user-a"): RequestContext {
  return {
    request_id: "r", session_id: "mcp:local-history", message: "", received_at: "2026-01-01T01:00:00Z",
    location: { kind: "local", workspace_id: "" },
    viewer: { role: "owner", user_id: user, visible_scopes: ["global", "user_profile"] },
  };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "profile-feedback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "profile.json");
  // Use a fresh service at every step to include restarts and disk migrations.
  const profile = () => createUserProfileService({ storage_path: path });
  let n = 0;
  const submit = (value: string, options: Partial<UpsertProfileInput> = {}, canLearn = () => true) =>
    profile().proposeFromLocalHistory!(owner(options.user_id), [{
      user_id: "user-a", scope: "global", category: "workflow", key: "routine_feedback_" + ++n,
      origin: "inferred", source_session_id: "agent:codex", excerpt: "test", value, ...options,
    }], canLearn);
  return { profile, submit, raw: () => JSON.parse(readFileSync(path, "utf8")) };
}

const original = "制作陶器时，先修坯，再上釉。";
const variation = "制作陶器的时候，我通常先修坯然后上釉。";
const changed = "制作陶器时，先修坯，再刻花。";

test("a hand-written active preference prevents duplicate review without endorsing other choices or contexts", async t => {
  const { profile, submit } = fixture(t);
  const entry = await profile().upsertEntry({ ...owner(), session_id: "manual" }, {
    user_id: "user-a", scope: "global", category: "workflow", key: "handwritten", value: original, origin: "explicit",
  });
  assert.equal(entry.status, "active");
  assert.deepEqual(await submit(variation), []);
  const input = { observation_count: 3, confidence: .7 };
  const [narrower] = await submit(original.slice(0, -1) + "，仅在使用白瓷泥时。", input);
  const [otherMethod] = await submit(changed.slice(0, -1) + "，仅在使用白瓷泥时。", input);
  assert.equal(narrower?.status, "draft");
  assert.equal(narrower.confidence, otherMethod?.confidence);
  assert.equal((await submit(changed))[0]?.status, "draft");
  assert.equal((await submit(variation, { user_id: "user-b" }))[0]?.status, "draft");
  assert.deepEqual(await profile().listEntries(owner(), { status: "active" }), [entry]);
  await profile().deleteEntry!(owner(), entry.entry_id, { suppress: false });
  assert.equal((await submit(variation)).length, 1);
});

test("approval suppresses a variant across readers and supports only a corroborated narrower context", async t => {
  const { profile, submit } = fixture(t);
  const [initial] = await submit(original);
  const active = await profile().reviewDraft(owner(), initial!.entry_id, "active");
  assert.deepEqual(await submit(variation, { source_session_id: "agent:opencode" }), []);
  const narrower = "制作陶器时，先修坯再上釉，仅在使用白瓷泥时。";
  const input = { observation_count: 2, confidence: .7 };
  const [supported] = await submit(narrower, input);
  const [different] = await submit(narrower.replace("上釉", "刻花"), input);
  assert.ok(supported!.confidence > different!.confidence);
  assert.equal(supported!.status, "draft");
  assert.equal(supported!.observation_count, 2);
  assert.deepEqual((await profile().listEntries(owner(), { status: "active" })), [active]);
  await profile().deleteEntry!(owner(), active.entry_id, { suppress: false });
  assert.equal((await submit(variation)).length, 1);
});

test("edited approvals protect the owner's decision across rewordings, without retaining earlier text", async t => {
  const { profile, submit, raw } = fixture(t);
  const [initial] = await submit(original);
  const fixed = await profile().updateEntry!(owner(), initial!.entry_id, { value: changed, promote_to_explicit: true });
  assert.deepEqual(await submit(variation, { source_session_id: "agent:opencode" }), []);
  assert.deepEqual(await submit(variation.replace("上釉", "刻花")), []);
  assert.equal(fixed.value, changed);
  assert.deepEqual(await profile().listEntries(owner()), [fixed]);
  assert.doesNotMatch(JSON.stringify(raw()), /上釉/);
  const exported = await profile().exportProfile(owner(), { scope_filter: ["global"] });
  assert.doesNotMatch(JSON.stringify(exported), /review_corrections|上釉/);
  await profile().deleteEntry!(owner(), fixed.entry_id);
  assert.equal(raw().review_corrections, undefined);
  assert.equal((await submit(variation)).length, 1);
});

test("editing before batch approval learns the correction, but rejection and purge discard it", async t => {
  const { profile, submit } = fixture(t);
  const [a] = await submit(original);
  await profile().updateEntry!(owner(), a!.entry_id, { value: changed });
  await profile().reviewDraftsBatch!(owner(), [a!.entry_id], "active");
  assert.deepEqual(await submit(variation), []);
  await profile().deleteEntry!(owner(), a!.entry_id, { suppress: false });
  const [b] = await submit(original);
  await profile().updateEntry!(owner(), b!.entry_id, { value: changed });
  await profile().reviewDraftsBatch!(owner(), [b!.entry_id], "rejected");
  await profile().deleteEntry!(owner(), b!.entry_id, { purge_tombstone: true });
  assert.equal((await submit(variation)).length, 1);
});

test("ignored choices are owner-local and preserve direction, numbers, timing and exceptions", async t => {
  const { profile, submit } = fixture(t);
  const [initial] = await submit(original);
  await profile().reviewDraft(owner(), initial!.entry_id, "rejected");
  assert.deepEqual(await submit(variation, { source_session_id: "agent:opencode" }), []);
  for (const value of [
    "制作陶器时，先上釉，再修坯。", "制作陶器时，先修坯，再上釉两次。", "制作陶器前，先修坯，再上釉。",
    "制作陶器时，先修坯，避免上釉。", "制作陶器时，先修坯，再上釉，除非釉料不足。",
  ]) assert.equal((await submit(value))[0]?.status, "draft", value);
  assert.deepEqual(await profile().listTombstones!(owner("user-b")), []);
  const [second] = await submit(variation, { user_id: "user-b", key: initial!.key });
  assert.equal(second?.status, "draft");
  await profile().reviewDraft(owner("user-b"), second!.entry_id, "active");
  assert.equal((await profile().listTombstones!(owner())).length, 1);
  assert.doesNotMatch(JSON.stringify(await profile().listTombstones!(owner())), /owner_id|decision/);
  await profile().deleteEntry!(owner(), initial!.entry_id);
  assert.deepEqual(await submit(variation), []);
});

test("restoring an ignored suggestion removes the learned veto and stale consent cannot change feedback", async t => {
  const { profile, submit, raw } = fixture(t);
  const [initial] = await submit(original);
  await profile().reviewDraft(owner(), initial!.entry_id, "rejected");
  const before = raw();
  assert.deepEqual(await submit(changed, {}, () => false), []);
  assert.deepEqual(raw(), before);
  await profile().restoreEntry!(owner(), initial!.entry_id, "draft");
  await profile().deleteEntry!(owner(), initial!.entry_id, { suppress: false });
  assert.equal((await submit(variation)).length, 1);
});
