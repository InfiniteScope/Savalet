import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPage, authorizeWorkspaces, canSend, chatBody, confirmPeer, DEFAULT_RELAY, forget, invitation,
  keepOffline, matches, MAX_OFFLINE_DOCUMENT, noteFrom,
  paired, prepare, saveReply } from "../public/library.js";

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

test("sv3 validates every direct endpoint and binds a custom DNS name only to an enabled relay", () => {
  const pin = "ef".repeat(32), code = "x".repeat(24), relayId = "q_".repeat(12);
  const origins = ["https://10.0.1.2:443", "https://100.64.0.32:1144", "https://172.21.0.2:65535", "https://192.168.1.2:1"];
  const encode = (hosts, suffix = relayId) => ["sv3", hosts.join(","), pin, code, suffix].join("|");
  const expected = { origin: origins[0], origins, pin, code, relayId };
  assert.deepEqual(invitation(encode(origins)), { ...expected, relayHost: DEFAULT_RELAY });
  assert.deepEqual(invitation(encode(origins, "")), { ...expected, relayId: "" });
  assert.deepEqual(invitation(encode(origins, relayId + "|relay.Example.org")), { ...expected, relayHost: "relay.example.org" });
  for (const extra of ["", origins[0], "https://10.0.0.1", "https://10.0.0.2:0", "https://10.0.0.1:65536",
    "https://10.0.0.1:01", "http://10.0.0.1:123", "https://8.8.8.8:123", "https://10.0.0.1:123/"]) {
    assert.throws(() => invitation(encode([origins[0], extra])), /invalidInvitation/);
  }
  assert.throws(() => invitation(encode([...origins, "https://10.0.0.5:123"])), /invalidInvitation/);
  for (const suffix of ["|relay.example.org", "abc", relayId + "|", relayId + "|relay.example.org|more"])
    assert.throws(() => invitation(encode(origins, suffix)), /invalidInvitation/);
  for (const value of ["https://relay.test", "a.b?test", "a.b#foo", "a.b:443", "a.b/path", "localhost", "foo.localhost",
    "a.b@host.test", "127.0.0.1", "10.2", "a..b", "-a.b", "a-.b", "a".repeat(64) + ".b", "中继.测试"]) {
    assert.throws(() => invitation(encode(origins, relayId + "|" + value)), /invalidInvitation/);
  }
});

test("until the saved device confirms, no sync or chat is permitted; replies from stale grants cannot confirm", () => {
  const { peer, local, state } = session();
  const result = { ...peer, scope: "mobile-demo", chat: true, chatTarget: "Model", transport: "relay", confirmRequired: true };
  state.peer = paired(result, "Phone");
  assert.throws(() => paired({ ...result, confirmRequired: "yes" }, "Phone"), /protocol/);
  assert.equal(canSend(local, state.peer), false);
  assert.throws(() => chatBody(state, state.peer, "a", 0, "hello"), /chat_disabled/);
  assert.throws(() => prepare(state, state.peer, [local.id]), /changed/);
  assert.throws(() => confirmPeer(state, state.peer, {}), /protocol/);
  assert.throws(() => confirmPeer(state, { ...state.peer, token: "y".repeat(43) }, { ok: true }), /changed/);
  assert.equal(state.peer.confirmRequired, true);
  confirmPeer(state, state.peer, { ok: true, transport: "direct" });
  assert.equal(state.peer.confirmRequired, false);
  assert.equal(state.peer.transport, "direct");
  assert.equal(canSend(local, state.peer), true);
  applyPage(state, state.peer, [], { cursor: 0, changes: [], hasMore: false, transport: "relay" });
  assert.equal(state.peer.transport, "relay");
  forget(state);
  assert.equal(state.notes.get(local.id), local);
});

test("chat needs a separate grant and a visible model destination", () => {
  const { peer, state } = session();
  for (const grant of [{}, { chat: true }, { chat: "true", chatTarget: "X" }, { chat: true, chatTarget: "\u202edomain" }]) {
    state.peer = paired({ ...peer, scope: "mobile-demo", ...grant }, "Test");
    assert.equal(state.peer.chat, false);
    assert.throws(() => chatBody(state, state.peer, "new", 0, "hello"), /chat_disabled/);
  }
});

test("a chat includes only recent text from its own thread, scoped to this pairing and model", () => {
  const { peer, state } = session();
  Object.assign(peer, { chat: true, chatTarget: "test · local", access: "read" });
  state.chats = [];
  for (const text of [" ", "x".repeat(4001), "\ud800", "\0"])
    assert.throws(() => chatBody(state, peer, "a", 0, text), /invalidMessage/);
  saveReply(state, peer, "b", 0, "other thread", "other response");
  for (let i = 0; i < 6; i++) saveReply(state, peer, "a", i * 2, "question " + i,
    i === 5 ? "x".repeat(3999) + "📚" : "answer " + i);
  const body = chatBody(state, peer, "a", 12, " new ");
  assert.deepEqual(Object.keys(body), ["message", "history"]);
  assert.equal(body.message, "new");
  assert.equal(body.history.length, 8);
  assert.deepEqual(body.history[0], { role: "user", content: "question 2" });
  assert.deepEqual(body.history[7], { role: "assistant", content: "x".repeat(3999) });
  assert.deepEqual(chatBody(state, peer, "new", 0, "hello").history, []);
  assert.throws(() => saveReply(state, peer, "a", 10, "stale message", "stale answer"), /changed/);
  for (const change of [{ token: "y".repeat(43) }, { deviceId: "new" }, { chatTarget: "other" }, { libraryId: "new" }]) {
    assert.throws(() => saveReply(state, { ...peer, ...change }, "a", 12, "question", "answer"), /changed/);
  }
  forget(state);
  assert.deepEqual(state.chats, []);
  assert.throws(() => saveReply(state, peer, "a", 12, "question", "late answer"), /chat_disabled/);
});

test("plain text only, Unicode-safe search and consistent limits", () => {
  assert.equal(matches(noteFrom("Ａlpha\n手写笔记📚"), " 笔记  aLPhA "), true);
  for (const text of [" ", "x".repeat(8193), "\0", "\ud800"]) assert.throws(() => noteFrom(text), /invalidNote/);
  assert.equal(noteFrom("x".repeat(8192)).text.length, 8192);
});

test("offline files and source locators follow live grants even during a notes sync", () => {
  const { state, peer } = session();
  Object.assign(peer, { chat: true, chatTarget: "demo" });
  Object.assign(state, { chats: [], offline: [] });
  const file = { workspaceId: "folder", docId: "id", path: "test.md", version: "one", title: "test",
    readable: true, excerpt: "Never copied into the source index", partial: true };
  authorizeWorkspaces(state, peer, ["folder"]);
  keepOffline(state, peer, file, "test 文档");
  assert.equal(state.offline[0].bytes, 11);
  assert.equal(state.offline[0].excerpt, undefined);
  assert.throws(() => keepOffline(state, peer, file, "overwrite"), /changed/);
  assert.throws(() => keepOffline(state, peer, file, "é".repeat(MAX_OFFLINE_DOCUMENT), "one"), /docLarge/);
  saveReply(state, peer, "thread", 0, "hello", "test", [file]);
  const answer = state.chats[0].messages[1];
  assert.equal(answer.sources[0].partial, true);
  assert.equal(answer.sources[0].excerpt, undefined);
  const pendingSync = state.peer;
  authorizeWorkspaces(state, peer, []);
  applyPage(state, pendingSync, [], {changes: [], cursor: 0, hasMore: false});
  assert.deepEqual(state.peer.workspaces, []);
  assert.deepEqual(state.offline, []);
  assert.deepEqual(state.chats[0].messages[1].sources, []);
  assert.throws(() => keepOffline(state, pendingSync, file, "later"), /knowledge_changed/);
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
