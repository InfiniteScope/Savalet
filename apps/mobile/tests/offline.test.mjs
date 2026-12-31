import assert from "node:assert/strict";
import test from "node:test";
import { localAnswer, localAvailable, lookupLocal } from "../public/offline.js";
import { authorizeWorkspaces, forget } from "../public/library.js";

function setup() {
  const state = {
    offline: ["room", "journal", "hot"].map((docId, i) => ({
      workspaceId: i === 2 ? "other" : "space", docId, title: docId, path: docId + ".md", version: "v2", readable: true,
    })),
    peer: { token: "a", libraryId: "library", deviceId: "phone", workspaces: ["space","other"] },
    notes: new Map([
      ["one", { id: "one", local: true, text: "冰岛行程中最难忘的是冰川。" }],
      ["two", { id: "two", local: false, text: "received-unconfirmed" }],
      ["three", { id: "three", local: true, libraryId: "library", text: "bound-upload" }],
    ]),
    chats: [],
  };
  const body = {
    room: "Soft carpets absorb sound in the study. [example](https://example.org)",
    journal: "Reading a cart manual",
    hot: "笔记内容\n\n" + "水".repeat(372) + "正常气压下，水的沸点是 100°C。",
  };
  const reads = [];
  const options = { state: () => state, getText: async (peer, item) => {
    assert.equal(peer.token, "a");
    reads.push(item.docId);
    return body[item.docId];
  } };
  const answer = (query, more) => localAnswer({ ...options, query, ...more });
  return { state, reads, body, answer, options };
}

test("offline answers quote a downloaded passage in Chinese and English, with stable locators", async () => {
  const { answer, state, body } = setup();
  const en = await answer("What carpets absorb sound?", { locale: "en" });
  assert.match(en.text, /Soft carpets absorb sound/);
  assert.ok(en.text.includes("[example](https://example.org)"));
  assert.deepEqual(en.sources, [state.offline[0]]);
  const zh = await answer("水的沸点是多少？");
  assert.match(zh.text, /100°C/);
  assert.equal(zh.sources.length, 1);
  const { focusStart, focusEnd, ...source } = zh.sources[0];
  assert.deepEqual(source, state.offline[2]);
  assert.ok(focusStart > 0 && focusEnd <= body.hot.length);
  assert.match(body.hot.slice(focusStart, focusEnd), /100°C/);
  assert.equal((await answer("art")).sources.length, 0);
  assert.equal((await answer("unrelated")).sources.length, 0);
  // A file name alone is a library hit, not an answer.
  assert.equal((await answer("journal")).sources.length, 0);
});

test("search reads the whole body and supports a path or a title", async () => {
  const { options } = setup();
  for (const [query, expected] of [["room.md", "room"], ["journal", "journal"], ["气压", "hot"], ["absorb", "room"]]) {
    const { hits } = await lookupLocal({ ...options, query, search: true });
    assert.deepEqual(hits.map(hit => hit.source.docId), [expected]);
  }
});

test("a line ending at the search window boundary keeps its following answer", async () => {
  const { answer, body } = setup();
  body.room = "x".repeat(370) + "\nSchedule\nDoors open at 8 PM.";
  const result = await answer("Schedule");
  assert.match(result.text, /Schedule Doors open at 8 PM/);
  assert.equal(result.sources[0].focusStart, 371);
});

test("scoped answers cannot read unrelated folders, notes or other versions", async () => {
  const { answer, reads } = setup();
  const scope = { workspaceId: "space", docId: "room", version: "v2" };
  assert.deepEqual((await answer("冰岛", { scope })).sources, []);
  assert.deepEqual(reads, ["room"]);
  assert.deepEqual((await answer("沸点", { scope: { workspaceId: "space" } })).sources, []);
  assert.deepEqual(reads, ["room", "room", "journal"]);
  await assert.rejects(answer("room", { scope: { ...scope, version: "v1" } }), /document_changed/);
  await assert.rejects(answer("room", { scope: { docId: "room" } }), /changed/);
  await assert.rejects(answer("room", { scope: { workspaceId: "secret" } }), /knowledge_changed/);
});

test("local-only questions work with hand-written notes and cannot consult synced or bound copies", async () => {
  const { state, answer, reads } = setup();
  assert.deepEqual((await answer("received-unconfirmed")).sources, []);
  assert.deepEqual((await answer("bound-upload")).sources, []);
  forget(state);
  reads.length = 0;
  assert.equal(localAvailable(state), true);
  assert.equal((await answer("冰岛")).sources[0].noteId, "one");
  state.notes.delete("one");
  assert.equal(localAvailable(state), false);
  assert.match((await answer("冰岛")).text, /没有本机资料/);
  assert.deepEqual(reads, []);
});

test("an intervening revocation, version update or cancellation drops a partly computed answer", async () => {
  for (const reason of ["revoke", "replace", "cancel", "forget"]) {
    const { state, answer, options } = setup();
    let cancelled = false;
    await assert.rejects(answer("carpets", {
      cancelled: () => cancelled,
      getText: async (peer, item) => {
        const text = await options.getText(peer, item);
        if (item.docId === "hot") {
          if (reason === "revoke") authorizeWorkspaces(state, peer, ["other"]);
          if (reason === "replace") state.offline = [{ ...state.offline[0], version: "v3" }];
          if (reason === "cancel") cancelled = true;
          if (reason === "forget") forget(state);
        }
        return text;
      },
    }), reason === "cancel" ? /cancelled/ : /changed/);
  }
});

test("only a few excerpts are retained even across a large number of repeated matches", async () => {
  const { answer, state } = setup();
  state.notes.clear();
  for (let i = 0; i < 500; i++) state.notes.set(String(i), { local: true, id: String(i), text: "航海手册" + i });
  const result = await answer("航海手册");
  assert.equal(result.sources.length, 4);
  assert.ok(result.text.length < 1800);
});
