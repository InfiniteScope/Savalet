import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPage, canSend, forget, invitation, matches, noteFrom, paired, prepare } from "../public/library.js";

function session() {
  const peer = paired({ deviceId: "alpha", libraryId: "demo", scope: "mobile-demo", token: "x".repeat(43) }, "Test");
  const local = noteFrom("Alpha\n手写笔记");
  return { peer, local, state: { peer, notes: new Map([[local.id, local]]) } };
}

test("an invitation is a private origin, exact fingerprint and code, never a URL to navigate to", () => {
  const pin = "a1".repeat(32), code = "B".repeat(24);
  for (const origin of ["https://192.168.0.11:8789", "https://100.64.0.1", "https://127.0.0.1:4430"]) {
    assert.deepEqual(invitation([origin, pin, code].join("|")), { origin, pin, code });
  }
  for (const host of ["https://17.0.0.1", "http://192.168.0.11:8789", "https://100.128.0.1", "https://127.1",
    "https://user@10.0.2.1", "https://10.0.0.1/a", "https://10.0.0.1:0", "https://10.0.0.1.test"]) {
    assert.throws(() => invitation([host, pin, code].join("|")), /invalidInvitation/);
  }
  for (const tail of ["bad|" + code, pin + "|short", pin + "|" + code + "|another"])
    assert.throws(() => invitation("https://127.0.0.1|" + tail), /invalidInvitation/);
});

test("read-only grants cannot bind even a new local note to an upload", () => {
  const { peer, local, state } = session();
  peer.access = "read";
  assert.equal(canSend(local, peer), false);
  assert.throws(() => prepare(state, peer, [local.id]), /changed/);
  assert.equal(state.notes.get(local.id).libraryId, undefined);
  assert.throws(() => paired({ ...peer, scope: "mobile-demo", access: "admin" }, "A"), /protocol/);
});

test("plain text only, Unicode-safe search and consistent limits", () => {
  assert.equal(matches(noteFrom("Ａlpha\n手写笔记📚"), " 笔记  aLPhA "), true);
  for (const text of [" ", "x".repeat(8193), "\0", "\ud800"]) assert.throws(() => noteFrom(text), /invalidNote/);
  assert.equal(noteFrom("x".repeat(8192)).text.length, 8192);
});

test("explicit selection binds notes before the network call, retries stay scoped", () => {
  const { peer, local, state } = session();
  const ids = [local.id];
  const changes = prepare(state, peer, ids);
  assert.deepEqual(Object.keys(changes[0]).sort(), ["createdAt", "id", "text"]);
  assert.deepEqual(prepare(state, peer, ids), changes);
  assert.equal(canSend(state.notes.get(local.id), { ...peer, libraryId: "other" }), false);
  assert.throws(() => prepare(state, peer, ids.concat(ids)), /changed/);
  applyPage(state, peer, changes, { cursor: 1, changes, hasMore: false });
  assert.equal(state.notes.size, 1);
  assert.equal(canSend(state.notes.get(local.id), state.peer), false);
  assert.throws(() => applyPage(state, peer, [], { cursor: 1, changes, hasMore: false }), /changed/);
});

test("lost response is reconciled by a read without duplicating or losing a bookmark", () => {
  const { peer, local, state } = session();
  const changes = prepare(state, peer, [local.id]);
  state.notes.get(local.id).starred = true;
  applyPage(state, peer, [], { cursor: 1, changes, hasMore: false });
  assert.equal(state.notes.get(local.id).starred, true);
  assert.equal(state.notes.get(local.id).sent, true);
});

test("remote records never acquire local privileges and are forgotten on revoke", () => {
  const { peer, local, state } = session();
  const foreign = { ...noteFrom("Remote"), starred: true };
  applyPage(state, peer, [], { cursor: 1, changes: [foreign], hasMore: false });
  assert.equal(canSend(state.notes.get(foreign.id), state.peer), false);
  assert.equal(state.notes.get(foreign.id).starred, undefined);
  forget(state);
  assert.deepEqual([...state.notes.keys()], [local.id]);
  assert.throws(() => applyPage(state, peer, [], { cursor: 1, changes: [foreign], hasMore: false }), /changed/);
  assert.throws(() => paired({ ...peer, scope: "other" }, "Test"), /protocol/);
});

test("conflicting IDs and malformed pages never advance the cursor", () => {
  const { peer, local, state } = session();
  const page = { cursor: 1, changes: [{ ...local, text: "conflict" }], hasMore: false };
  assert.throws(() => applyPage(state, peer, [], page), /id_conflict/);
  for (const invalid of [{ cursor: -1 }, { cursor: 4 }, { hasMore: true }, { changes: [null] }]) {
    assert.throws(() => applyPage(state, peer, [], { ...page, ...invalid }), /protocol/);
  }
  assert.equal(state.peer.cursor, 0);
  assert.equal(state.notes.get(local.id).text, local.text);
});
