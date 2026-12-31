import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { RequestContext } from "@savalet/contracts";
import { createUserProfileService } from "@savalet/profile-user";
import { OWNER_USER_ID } from "../context.ts";
import { createMobileProfile } from "./profile.ts";

const ctx: RequestContext = {
  request_id: "test", session_id: "desktop", message: "test", received_at: new Date().toISOString(),
  viewer: { role: "owner", user_id: OWNER_USER_ID, visible_scopes: ["ws:work"] }, location: { kind: "local" },
};
const suggestion = { op: "propose", category: "communication", label: "Format", value: "Summarize before giving details." };
const add = { user_id: OWNER_USER_ID, category: "interest", scope: "global", origin: "explicit",
  value: "Watch birds", source_session_id: "private-session", excerpt: "private chat" } as const;

async function fixture(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "mobile-profile-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "isolated.json");
  const service = createUserProfileService({ storage_path: path });
  const profile = createMobileProfile(() => service);
  const run = (body: unknown, device = "phone", signal = new AbortController().signal) => profile.query(device, body, signal, () => true);
  const list = async (body: object = {}, device = "phone") => {
    const page = await run({ op: "list", ...body }, device);
    assert.ok("entries" in page);
    return page;
  };
  return { service, list, run, path };
}

test("phones see global active preferences only, no evidence, unrelated drafts, workspaces or other owners", async t => {
  const { service, run, list } = await fixture(t);
  await service.upsertEntry(ctx, { ...add, key: "main", pinned: true });
  await service.upsertEntry(ctx, { ...add, key: "work", scope: "ws:work", value: "not public" });
  await service.upsertEntry(ctx, { ...add, key: "pending", origin: "inferred", value: "private draft" });
  const observation = await service.upsertEntry(ctx, { ...add, key: "reading_context",
    origin: "inferred", source_session_id: "knowledge_synthesis", value: "private reference" });
  await service.reviewDraft(ctx, observation.entry_id, "active");
  await service.upsertEntry({ ...ctx, viewer: { ...ctx.viewer, user_id: "another" } }, { ...add, user_id: "another" });
  await run(suggestion);
  const result = await list();
  assert.equal(result.active, 1);
  assert.equal(result.drafts, 1);
  assert.equal(result.entries[0]?.value, add.value);
  const hint = await run({ op: "topics" });
  assert.ok("topics" in hint);
  assert.deepEqual(Object.keys(hint), ["topics"]);
  assert.doesNotMatch(JSON.stringify(hint), /private|not public|draft|work|session/i);
  await assert.rejects(run({ op: "topics", scope: "ws:work" }));
  assert.equal(result.entries[0]?.pinned, true);
  assert.doesNotMatch(JSON.stringify(result), /private|pending|work|another|evidence|agent:/);
  assert.equal((await list({ status: "draft" }, "other")).drafts, 0);
  assert.equal((await list({ status: "draft", q: "forMAT" })).entries.length, 1);
  assert.equal((await list({ q: "forMAT" })).entries.length, 0);
  for (const bad of [{ ...suggestion, origin: "explicit" }, { ...suggestion, scope: "ws:work" }, { ...suggestion, value: "a".repeat(801) },
    { ...suggestion, category: "bogus" }, { op: "list", status: "rejected" }, { op: "list", viewer: ctx.viewer },
    { op: "list", offset: -1 }, { op: "review" }, { op: "withdraw", id: "x" }, { ...suggestion, value: "\udfff" }]) {
    await assert.rejects(run(bad), { status: 400 });
  }
  for (let i = 0; i < 20; i++) await service.upsertEntry(ctx, { ...add, key: "note_" + i, value: "extra " + i });
  const first = await list();
  assert.equal(first.entries.length, 20);
  assert.equal(first.next, 20);
  assert.equal((await list({ offset: first.next })).entries.length, 1);
});

test("adding, revising, withdrawing and reviewing use the desktop draft store without silently changing active preferences", async t => {
  const { service, run, list } = await fixture(t);
  const saved = await service.upsertEntry(ctx, add);
  const ref = async () => {
    const page = await list({ status: "draft" });
    assert.equal(page.drafts, 1);
    const { id, version } = page.entries[0]!;
    return { id, version };
  };
  await run(suggestion);
  await run(suggestion);
  const before = await ref();
  await assert.rejects(run({ ...suggestion, ...before, value: "impersonated" }, "other"), { status: 409 });
  await assert.rejects(run({ op: "withdraw", ...before }, "other"), { status: 409 });
  await assert.rejects(run({ op: "withdraw", id: saved.entry_id, version: saved.updated_at }), { status: 409 });
  await run({ ...suggestion, ...before, value: "Illustrate key concepts." });
  await assert.rejects(run({ op: "withdraw", ...before }), { status: 409 });
  const after = await ref();
  assert.notEqual(before.id, after.id);
  await run({ op: "withdraw", ...after });
  assert.equal((await list()).drafts, 0);
  assert.deepEqual(await service.listEntries(ctx), [saved]);
  await run(suggestion);
  const reviewed = await ref();
  await service.reviewDraft(ctx, reviewed.id, "active");
  await assert.rejects(run({ op: "withdraw", ...reviewed }), { status: 409 });
  assert.equal((await list()).active, 2);
  assert.equal((await list()).drafts, 0);
});

test("revoking while a writer waits for the store lock cancels the operation", async t => {
  const { service, run, path } = await fixture(t);
  const profile = createMobileProfile(() => service);
  const live = new AbortController().signal;
  await assert.rejects(profile.query("phone", { op: "list" }, live, () => false), { status: 403 });
  await assert.rejects(profile.query("phone", suggestion, live, () => false), { status: 403 });
  const controller = new AbortController();
  const lock = new DatabaseSync(path + ".lock.sqlite");
  lock.exec("BEGIN IMMEDIATE");
  const pending = run(suggestion, "phone", controller.signal);
  await delay(30);
  controller.abort();
  lock.close();
  await assert.rejects(pending, { status: 403 });
  assert.deepEqual(await service.listEntries(ctx), []);
  await assert.rejects(run({ op: "list" }, "phone", controller.signal), { status: 403 });
});
