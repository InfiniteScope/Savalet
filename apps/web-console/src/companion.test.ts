import assert from "node:assert/strict";
import test from "node:test";
import { fileDisplayPath } from "./client/lib/library-list.ts";
import { allowedNoteTitle, captureTargets, companionRestoreHint, noteTitle, replyNote, suggestedNoteTitle } from "./client/lib/companion.ts";
import { isSendKey } from "./client/lib/ui-prefs.ts";
import { settingsDestinations } from "./client/lib/settings-search.ts";

test("desktop actions only appear in the owner's desktop settings search", () => {
  for (const [keyword, id] of [["托盘", "closeMode"], ["close", "closeMode"], ["悬浮球", "companion"], ["floating", "companion"]]) {
    const visible = (owner: boolean, desktop: boolean) =>
      settingsDestinations(keyword, "zh", owner, desktop).some(row => row.id === id);
    assert.equal(visible(true, true), true);
    assert.equal(visible(true, false), false);
    assert.equal(visible(false, true), false);
  }
});

test("the hide hint gives a restore route available on the current desktop", () => {
  assert.match(companionRestoreHint(true, false, false), /右键.*托盘.*显示悬浮窗/);
  assert.match(companionRestoreHint(true, true, false), /菜单栏/);
  assert.match(companionRestoreHint(false, false, false), /设置.*常规.*显示/);
  assert.doesNotMatch(companionRestoreHint(false, false, true), /tray/i);
});

test("catalog and capture paths retain native separators and fall back to relative names", () => {
  const file = "笔记/一 条.md";
  assert.equal(fileDisplayPath("D:\\项目\\", file), "D:\\项目\\笔记\\一 条.md");
  assert.equal(fileDisplayPath("\\\\home\\共享", file), "\\\\home\\共享\\笔记\\一 条.md");
  assert.equal(fileDisplayPath("C:\\", file), "C:\\笔记\\一 条.md");
  assert.equal(fileDisplayPath("/home/me/", file), "/home/me/" + file);
  assert.equal(fileDisplayPath("/", file), "/" + file);
  assert.equal(fileDisplayPath(undefined, file), file);
});

test("capture destinations are writable personal libraries with full indexing", () => {
  const privateRow = { name: "Notes", id: "notes", visibility: "ws:personal", allow_owner_write: true };
  const rows = [
    privateRow, { ...privateRow, id: "read", allow_owner_write: false },
    { ...privateRow, id: "unindexed", default_depth: "manifest-only" },
    { ...privateRow, id: "pub", visibility: "blog-public" },
    { ...privateRow, id: "pub2", visibility: "blog-public:work" },
    { ...privateRow, id: "local", is_default_notes: true, default_depth: "deep-index" },
  ];
  assert.deepEqual(captureTargets(rows).map(row => row.id), ["local", "notes"]);
});

test("capture titles keep document names and reject paths, devices and oversize names", () => {
  assert.equal(noteTitle("小组会议.三月.md"), "小组会议.三月");
  assert.equal(noteTitle("a:b.pdf"), "a-b");
  for (const name of ["", ".env", "foo/bar", "a\\b", "..", "aux", "CoN.log", "LPT9", "a*", "词".repeat(81)]) {
    assert.equal(allowedNoteTitle(name), false, name);
  }
  assert.ok(allowedNoteTitle(noteTitle("春".repeat(150) + ".pdf")));
  assert.ok(allowedNoteTitle(noteTitle("𠀀".repeat(95) + ".md")));
  assert.ok(allowedNoteTitle("3 月 5 日 · 会议纪要"));
});

test("a reply becomes a local Markdown draft without changing content or treating a question as a path", () => {
  const reply = "**2026**\n\n- Example\n    fn()";
  assert.deepEqual(replyNote("进度 v2.3 / 计划？\n附加要求", reply), {
    kind: "reply", name: "进度 v2.3 - 计划", content: reply,
  });
  assert.equal(suggestedNoteTitle("  \n## 会议记录 \r\n原始内容"), "会议记录");
  assert.equal(suggestedNoteTitle(" CON\nnot a name"), "");
  assert.equal(suggestedNoteTitle(" \n  "), "");
  assert.ok(allowedNoteTitle(suggestedNoteTitle("../x/z///\nsecond line")));
  assert.equal(suggestedNoteTitle("字".repeat(50)), "字".repeat(42));
});

test("sending in either composer honors the selected shortcut and IME composition", () => {
  const enter = { key: "Enter", keyCode: 13, isComposing: false, ctrlKey: false, metaKey: false, shiftKey: false };
  assert.ok(isSendKey(enter, "enter"));
  assert.ok(!isSendKey({ ...enter, shiftKey: true }, "enter"));
  assert.ok(!isSendKey(enter, "ctrl_enter"));
  assert.ok(isSendKey({ ...enter, metaKey: true }, "ctrl_enter"));
  assert.ok(isSendKey({ ...enter, ctrlKey: true }, "ctrl_enter"));
  for (const mode of ["enter", "ctrl_enter"] as const) {
    assert.ok(!isSendKey({ ...enter, ctrlKey: true, isComposing: true }, mode));
    assert.ok(!isSendKey({ ...enter, metaKey: true, keyCode: 229 }, mode));
    assert.ok(!isSendKey({ ...enter, ctrlKey: true, key: "o" }, mode));
  }
});
