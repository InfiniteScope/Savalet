import assert from "node:assert/strict";
import test from "node:test";
import { allowedNoteTitle, captureTargets, noteTitle } from "./client/lib/companion.ts";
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
  assert.ok(allowedNoteTitle("3 月 5 日 · 会议纪要"));
});
