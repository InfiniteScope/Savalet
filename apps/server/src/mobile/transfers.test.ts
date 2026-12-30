import test from "node:test";
import assert from "node:assert/strict";
import { deviceAccess } from "./device-access.ts";
import { mobileTransfers } from "./transfers.ts";
import type { MobileKnowledge } from "./knowledge.ts";
import { normalizeAppConfig } from "../config.ts";

const input = { op: "submit", workspaceId: "one", nonce: "once", text: "验证".repeat(4000) };
function setup() {
  const [workspace] = normalizeAppConfig({ workspaces: [
    { id: "test", name: "Inbox", path: process.cwd(), visibility: "ws:test", allow_owner_write: true },
  ] }).workspaces;
  let frozen = false;
  const doc = { workspaceId: "one", docId: "doc", title: "A", path: "other.md", version: "v1", readable: true };
  const workspaces = () => [{ id: "one", name: "Inbox", writable: true }];
  const library: MobileKnowledge = {
    workspaces, resolveWorkspace: id => id === "one" ? workspace : undefined,
    async query(_, body) {
      if ((body as { op: string }).op === "list") return { workspaces: frozen ? [] : workspaces() };
      return { item: doc, text: "original" };
    },
  };
  const access = deviceAccess(library);
  access.set("device", ["one"]);
  const writes: string[] = [];
  const queue = mobileTransfers(access, library, async args => {
    assert.equal(args.valid(), true);
    assert.match(args.path, /^Mobile-[a-f0-9-]{36}\.md$/);
    writes.push(args.text);
    return "saved";
  });
  const submit = (patch: Record<string, unknown> = {}) => queue.query("device", "phone", { ...input, ...patch });
  return { queue, submit, writes, doc, freeze() { frozen = true; }, access };
}

test("owner approval binds the exact draft, is idempotent and never accepts handset paths", async () => {
  const { queue, submit, writes } = setup();
  await assert.rejects(submit(), /upload_disabled/);
  queue.enable("device", true);
  for (const patch of [{ path: "injected" }, { workspaceId: "other" }, { text: "a".repeat(8193) },
    { docId: "doc" }, { docId: "doc", version: "v1" }]) await assert.rejects(submit(patch));
  const [first, second] = await Promise.all([submit(), submit()]);
  assert.deepEqual(first, second);
  await assert.rejects(submit({ text: "changed" }), /id_conflict/);
  assert.equal(queue.pending().length, 1);
  assert.deepEqual(writes, []);
  const { id } = first.receipt!;
  assert.equal(await queue.decide(id, true, () => false), "stale");
  const commit = queue.decide(id, true, () => true);
  assert.equal(await queue.decide(id, false, () => true), "busy");
  assert.equal(await commit, "ok");
  assert.equal((await submit()).receipt!.status, "saved");
  assert.equal(await queue.decide(id, true, () => true), "stale");
  assert.deepEqual(writes, [input.text]);
  queue.enable("other", true);
  assert.deepEqual(await queue.query("other", "other", { op: "status" }), { receipts: [] });
});

test("stale mobile edits, revoked devices and frozen workspaces cannot commit", async () => {
  const { queue, submit, writes, doc, freeze, access } = setup();
  queue.enable("device", true);
  doc.path = "Mobile-45493539-f655-41e2-8e20-ad2a0e44a7df.md";
  await assert.rejects(submit({ docId: "doc", version: "v1" }), /document_changed/);
  const created = (await submit({ nonce: "start" })).receipt!;
  assert.equal(await queue.decide(created.id, true, () => true), "ok");
  doc.path = created.title;
  writes.length = 0;
  const change = await submit({ docId: "doc", version: "v1" });
  doc.version = "v2";
  assert.equal(await queue.decide(change.receipt!.id, true, () => true), "conflict");
  const next = await submit({ nonce: "next" });
  freeze();
  assert.equal(await queue.decide(next.receipt!.id, true, () => true), "failed");
  assert.equal(await queue.decide(next.receipt!.id, false, () => true), "ok");
  assert.equal(next.receipt!.status, "rejected");
  queue.revoke("device");
  access.revoke("device");
  assert.deepEqual(queue.pending(), []);
  await assert.rejects(submit(), /upload_disabled/);
  assert.deepEqual(writes, []);
});
