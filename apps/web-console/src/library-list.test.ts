import { test } from "node:test";
import assert from "node:assert/strict";
import { libraryList, indexLabel } from "./client/lib/library-list.ts";
import { startingPoints, type StarterContext } from "./client/lib/chat-starters.ts";
import type { KnowledgePartitionInfo } from "./client/lib/types.ts";

const times = { created_at: "2026-05-16", updated_at: "2026-05-16" };
const groups = [
  { ...times, id: "lab", name: "研究" },
  { ...times, id: "empty", name: "期刊" },
];
const book: KnowledgePartitionInfo = {
  ...times, id: "book", name: "笔记", scope: "ws:book", group_id: "lab",
  roots: [{ workspace_id: "library", path: "D:\\Books\\Papers", name: "paper", allow_owner_write: false,
    added_at: times.created_at, file_count: 2000, indexed_count: 532 }],
  file_count: 2000, indexed_count: 532,
};
const other = { ...book, id: "music", name: "音乐", group_id: null, roots: [] };

test("on-demand folders stay visible without inflating index progress", () => {
  const folder = { ...book.roots[0]!, default_depth: "catalog-only", indexed_count: 0 };
  const only = { ...book, roots: [folder], indexed_count: 0 };
  assert.equal(indexLabel(only, false), "按需读取 · 2,000 个文件");
  assert.equal(indexLabel(folder, true), "Read on demand · 2,000 files");
  const mixed = { ...book, file_count: 4000, roots: [...book.roots, folder] };
  assert.equal(indexLabel(mixed, false), "已索引 532/2,000 · 1 个目录按需读取");
  assert.equal(indexLabel(mixed, true), "532/2,000 indexed · 1 folder on demand");
});

test("folder search matches combined paths and group names without losing the original scope", () => {
  const match = libraryList(groups, [book, other], "研究 ＢooKS/Papers 笔记");
  assert.equal(match.count, 1);
  assert.equal(match.sections[0]?.rows[0], book);
  assert.equal(match.ungrouped.length, 0);
  assert.equal(libraryList(groups, [book], "期刊").sections[0]?.group.id, "empty");
  assert.equal(libraryList(groups, [book, other], "音乐").ungrouped[0], other);
  const dangling = { ...book, group_id: "gone" };
  assert.equal(libraryList(groups, [dangling], "").ungrouped[0], dangling);
  assert.equal(indexLabel(book, false), "已索引 532/2,000");
  assert.equal(indexLabel({ ...book, file_count: 0, indexed_count: 0 }, true), "No files");
});

const start: StarterContext = {
  configured: false, canManageLocal: true, activeId: "", work: false, onlyLibrary: false,
  partitions: [], hasAttachment: false,
};

test("a first visit never assumes a model, local folder access or existing personal papers", () => {
  assert.deepEqual(startingPoints(start).actions, ["model", "folder", "agents"]);
  const remote = startingPoints({ ...start, canManageLocal: false });
  assert.deepEqual(remote.actions, ["model", "agents"]);
  const empty = startingPoints({ ...start, onlyLibrary: true, configured: true });
  assert.ok(!empty.actions.some(action => ["ask", "recent", "plan"].includes(action)));
});

test("starting points use the current scope, attachments and mode", () => {
  const ready = { ...start, configured: true, partitions: [book] };
  assert.deepEqual(startingPoints(ready).actions, ["ask", "recent", "discover"]);
  assert.equal(startingPoints({ ...ready, work: true }).actions[0], "plan");
  assert.equal(startingPoints({ ...ready, hasAttachment: true }).actions[0], "attachment");
  const missing = startingPoints({ ...ready, activeId: "missing" });
  assert.equal(missing.actions[0], "select");
  assert.ok(!missing.actions.includes("ask"));
  const explicit = { ...ready, partitions: [{ ...book, rag_overrides: { include_in_default_search: false } }] };
  assert.ok(!startingPoints(explicit).actions.includes("recent"));
  assert.ok(startingPoints({ ...explicit, activeId: "book" }).actions.includes("recent"));
});
