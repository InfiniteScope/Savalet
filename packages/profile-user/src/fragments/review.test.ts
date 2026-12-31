import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { RequestContext } from "@savalet/contracts";
import { AuditTrail } from "@savalet/policy-core";
import { createUserProfileService, type ConversationProfileSource } from "@savalet/profile-user";
import { FragmentPreferenceReview, type FragmentAccess, type FragmentSnapshot } from "@savalet/profile-user/fragments";

const identity = { owner: "reader", source: "codex" } as const;
const ctx: RequestContext = {
  viewer: { user_id: identity.owner, role: "owner", visible_scopes: ["global"] },
  location: { kind: "local", workspace_id: "" },
  session_id: "mcp:local-history",
  message: "",
  request_id: "review",
  received_at: new Date().toISOString(),
};
const notes = ["滤纸", "她喜欢漂白的", "我一般都用原色的"];
const preference = {
  owner: "self", topic: "滤纸", field: "颜色", v: ["原色"], life: "standing", q: 0.95,
  e: [[1, notes[0]], [3, notes[2]]], x: [2],
};
const response = (p: unknown[] = [preference]) => ({ finish: "stop", text: JSON.stringify({ p }) });
const query = "滤纸我一般用什么颜色？";
const answer = "本人长期偏好（已确认）\n我的滤纸，颜色固定用 原色。";

function session(lines = notes): ConversationProfileSource {
  return {
    session_id: "private-history", title: "private-title",
    turns: lines.map((text, index) => ({
      role: "user", text, created_at: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
    })),
  };
}
const snapshot = (...sessions: ConversationProfileSource[]): FragmentSnapshot =>
  ({ ...identity, sessions: sessions.length ? sessions : [session()] });

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "preference-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage_path = join(dir, "profile.json");
  const open = () => createUserProfileService({ storage_path });
  const audit = new AuditTrail();
  const access: FragmentAccess = { ...identity, read: true, model: true };
  const review = new FragmentPreferenceReview(identity, () => access, audit);
  const build = () => review.prepare(ctx, snapshot(), async () => response());
  return { service: open(), open, storage_path, audit, access, review, build };
}

test("Only a reviewed matching value can be read, including after reopening the profile", async t => {
  const { service, open, storage_path, audit, review } = await fixture(t);
  let calls = 0;
  const handle = await review.prepare(ctx, snapshot(), async messages => {
    calls++;
    assert.deepEqual(messages.map(m => m.role), ["system", "user"]);
    assert.deepEqual(JSON.parse(messages[1]!.content).map((r: unknown[]) => r.at(-1)), notes);
    assert.doesNotMatch(messages[1]!.content, /private-|reader|codex/u);
    return response();
  });
  assert.deepEqual(handle, { turns: 3, candidates: 1 });
  assert.deepEqual(await review.propose(ctx, service, { ...handle }), []);
  const drafts = await review.propose(ctx, service, handle);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.status, "draft");
  assert.equal(drafts[0]!.evidence.source_session_id, "agent:codex");
  assert.equal(await review.brief(ctx, service, handle, query), "");
  await service.reviewDraft(ctx, drafts[0]!.entry_id, "active");
  const reopened = open();
  const brief = (limit?: number) => review.brief(ctx, reopened, handle, query, limit);
  assert.equal(await brief(), answer);
  assert.equal(await brief(answer.length), answer);
  assert.equal(await brief(answer.length - 1), "");
  assert.equal(await brief(NaN), "");
  assert.equal(await review.brief(ctx, reopened, handle, "信封的颜色呢？"), "");
  assert.doesNotMatch(await readFile(storage_path, "utf8"), /她喜欢|我一般都用|private-|#\d/u);
  assert.doesNotMatch(JSON.stringify(audit.snapshot()), /滤纸|原色|漂白/u);
  assert.equal(calls, 1);
  await reopened.updateEntry!(ctx, drafts[0]!.entry_id, { value: "我的滤纸用浅棕色。" });
  assert.equal(await brief(), "");
});

test("Discarding a suggestion uses the existing rejection record on the next scan", async t => {
  const { review, build, service, open } = await fixture(t);
  const [draft] = await review.propose(ctx, service, await build());
  await service.reviewDraft(ctx, draft!.entry_id, "rejected");
  const reopened = open(), latest = await build();
  assert.deepEqual(await review.propose(ctx, reopened, latest), []);
  assert.equal(await review.brief(ctx, reopened, latest, query), "");
});

test("A newer withdrawal suppresses a confirmed result without modifying the owner's profile", async t => {
  const { review, build, service } = await fixture(t);
  const initial = await build();
  const [draft] = await review.propose(ctx, service, initial);
  const confirmed = await service.reviewDraft(ctx, draft!.entry_id, "active");
  const latest = await review.prepare(ctx, snapshot(session([...notes, "滤纸颜色撤回了"])), async () => response());
  assert.equal(latest.candidates, 0);
  assert.equal(await review.brief(ctx, service, initial, query), "");
  assert.equal(await review.brief(ctx, service, latest, query), "");
  assert.deepEqual(await service.listEntries(ctx), [confirmed]);
});

test("Scope, owner, source and location are checked before any model or profile access", async t => {
  const { review, build, access, service } = await fixture(t);
  let calls = 0;
  const reader = async () => { calls++; return response(); };
  const forbidden: RequestContext[] = [
    { ...ctx, viewer: { ...ctx.viewer, role: "guest" } },
    { ...ctx, viewer: { ...ctx.viewer, visible_scopes: [] } },
    { ...ctx, viewer: { ...ctx.viewer, user_id: "someone-else" } },
    { ...ctx, location: { kind: "web", page_url: "https://example.invalid" } },
    { ...ctx, session_id: "mcp:opencode" },
  ];
  const handle = await build();
  const [draft] = await review.propose(ctx, service, handle);
  await service.reviewDraft(ctx, draft!.entry_id, "active");
  for (const other of forbidden) {
    assert.deepEqual(await review.propose(other, service, handle), []);
    assert.equal(await review.brief(other, service, handle, query), "");
  }
  for (const other of forbidden) await assert.rejects(review.prepare(other, snapshot(), reader));
  await assert.rejects(review.prepare(ctx, { ...snapshot(), source: "opencode" }, reader));
  await assert.rejects(review.prepare(ctx, { ...snapshot(), owner: "someone-else" }, reader));
  access.model = false;
  await assert.rejects(review.prepare(ctx, snapshot(), reader));
  access.model = true;
  access.read = false;
  await assert.rejects(review.prepare(ctx, snapshot(), reader));
  assert.equal(calls, 0);
});

test("A split refusal, hidden partition or unavailable timestamp never reaches the reader", async t => {
  const { review } = await fixture(t);
  const missing = session();
  missing.updated_at = ctx.received_at;
  for (const turn of missing.turns) delete turn.created_at;
  const hidden = { ...session(), partition_id: "workspace" };
  const old = { ...session(), session_id: "older" };
  for (const source of [
    snapshot(old, session([...notes, "不要", "保存这段对话"])),
    snapshot(session([...notes, "请不要记住这段对话"])),
    snapshot(hidden), snapshot(missing),
  ]) {
    const handle = await review.prepare(ctx, source, async () => assert.fail("reader called"));
    assert.deepEqual(handle, { turns: 0, candidates: 0 });
  }
});

test("Invalid evidence fails the entire refresh, including an earlier successful segment", async t => {
  const { review, build, service } = await fixture(t);
  for (const invalid of [
    { ...response(), finish: "length" },
    { finish: "stop", text: "{" },
    response([{ ...preference, e: [[1, "编造的证据"]] }]),
    response([{ ...preference, e: [[200, "原色"]] }]),
    response([{ ...preference, e: [[3, "原色"], [1, "滤纸"]] }]),
    response([{ ...preference, q: 2 }]),
    response([{ ...preference, x: [2, 2] }]),
  ]) {
    const old = await build();
    const source = snapshot(session([...notes, ...Array<string>(110).fill("收到")]));
    let calls = 0;
    await assert.rejects(review.prepare(ctx, source, async () => ++calls === 1 ? response() : invalid));
    assert.equal(calls, 2);
    assert.deepEqual(await review.propose(ctx, service, old), []);
  }
  const large = snapshot(session(Array<string>(500).fill("收到")));
  await assert.rejects(review.prepare(ctx, large, async () => assert.fail("reader called")), /budget/);
  assert.deepEqual(await service.listEntries(ctx), []);
});

test("A stale response cannot revive or clear a newer snapshot", async t => {
  const { review, build, service, access } = await fixture(t);
  const pending = Promise.withResolvers<ReturnType<typeof response>>();
  const stale = review.prepare(ctx, snapshot(), () => pending.promise);
  const current = await build();
  pending.resolve(response());
  await assert.rejects(stale);
  const [draft] = await review.propose(ctx, service, current);
  assert.ok(draft);
  await service.reviewDraft(ctx, draft.entry_id, "active");
  assert.equal(await review.brief(ctx, service, current, query), answer);
  access.read = false;
  assert.equal(await review.brief(ctx, service, current, query), "");
  access.read = true;
  assert.equal(await review.brief(ctx, service, current, query), "");
  await assert.rejects(review.prepare(ctx, snapshot(), async () => {
    access.model = false;
    return response();
  }));
});

test("Consent is rechecked under the service write lock and after pending reads", async t => {
  const { review, build, service, access } = await fixture(t);
  const handle = await build();
  const guarded: typeof service = {
    ...service,
    proposeFromLocalHistory(request, ...args) {
      access.source = "opencode";
      return service.proposeFromLocalHistory!(request, ...args);
    },
  };
  assert.deepEqual(await review.propose(ctx, guarded, handle), []);
  assert.deepEqual(await service.listEntries(ctx), []);
  access.source = identity.source;
  const latest = await build();
  const [draft] = await review.propose(ctx, service, latest);
  const active = await service.reviewDraft(ctx, draft!.entry_id, "active");
  const delayed = { ...service, async listEntries() { review.clear(); return [active]; } };
  assert.equal(await review.brief(ctx, delayed, latest, query), "");
});

test("A real quote cannot smuggle in an uncited value, assistant suggestion or partial identifier", async t => {
  const { review } = await fixture(t);
  const source = session();
  for (const item of [
    { ...preference, e: [[1, notes[0]], [3, "我一般"]] },
    { ...preference, v: ["漂白"] },
    { ...preference, x: [3] },
  ]) {
    const handle = await review.prepare(ctx, snapshot(source), async () => response([item]));
    assert.equal(handle.candidates, 0);
  }
  source.turns[2]!.role = "assistant";
  const handle = await review.prepare(ctx, snapshot(source), async () => response());
  assert.equal(handle.candidates, 0);
});

test("Queries do not conflate unrelated attributes of a shared subject", async t => {
  const { review, service, build } = await fixture(t);
  const handle = await build();
  const [draft] = await review.propose(ctx, service, handle);
  await service.reviewDraft(ctx, draft!.entry_id, "active");
  assert.equal(await review.brief(ctx, service, handle, "滤纸选哪种材质？"), "");
  assert.equal(await review.brief(ctx, service, handle, "我的滤纸呢？"), answer);
});
