import assert from "node:assert/strict";
import test from "node:test";
import { groupAtlasDocuments } from "./atlas-groups.ts";
import type { AtlasNode } from "./types.ts";

function doc(id: string, patch: Partial<AtlasNode> = {}): AtlasNode {
  return { id, kind: "document", doc_id: id, ring: 3, label: id, parent_id: "topic", doc_count: 1,
    weight: 1, pinned: false, ...patch };
}
const options = { grouping: "domain", query: "", filter: "all", en: false } as const;
const hierarchy = [
  doc("domain", { kind: "domain", label: "Reading", parent_id: "root", ring: 1 }),
  doc("topic", { kind: "topic", label: "Novels", parent_id: "domain", ring: 2 }),
];

test("tree groups all graph documents once, even beyond the canvas sample or without a parent", () => {
  const nodes = [
    ...hierarchy, doc("tag", { kind: "tag", ring: 4 }),
    ...Array.from({ length: 103 }, (_, i) => doc(String(i), { tags: ["a", "b"] })),
    doc("duplicate", { doc_id: "3" }), doc("missing", { parent_id: null }),
  ];
  const { groups, total, matched } = groupAtlasDocuments({ nodes }, options);
  assert.equal(total, 104);
  assert.equal(matched, total);
  assert.deepEqual(groups.map(g => [g.label, g.documents.length]), [["Reading", 103], ["未分类", 1]]);
  assert.equal(groups[0]?.children.get("topic")?.documents.length, 103);
});

test("queries and filters narrow the denominator, keeping the total and grouping context", () => {
  const nodes = [...hierarchy, doc("a", { pinned: true, tags: ["Read"], partition_name: "Library", rel_path: "Shelf/1.md" }),
    doc("b", { recently_active: true })];
  for (const query of ["#READ", "Shelf/", "library", " novels ", "READING"]) {
    const result = groupAtlasDocuments({ nodes }, { ...options, query, filter: "pinned" });
    assert.equal(result.total, 2);
    assert.equal(result.matched, 1);
    assert.equal(result.groups[0]?.documents[0]?.id, "a");
  }
  assert.equal(groupAtlasDocuments({ nodes }, { ...options, filter: "recent", query: "#read" }).matched, 0);
});

test("distribution normalizes extensions, keeps MIME fallbacks and puts missing local months last", () => {
  const nodes = [doc("a", { rel_path: "info.md", source_updated_at: "2025-10-01T00:00:00" }),
    doc("b", { rel_path: "D:\\Docs\\old.MD", source_updated_at: "2025-07-31T23:30:00" }),
    doc("c", { rel_path: "docs.md/README", mime: "text/plain; charset=UTF-8", source_updated_at: "invalid" })];
  const by = (grouping: "month" | "format") =>
    groupAtlasDocuments({ nodes }, { ...options, grouping, en: true }).groups.map(g => [g.label, g.documents.length]);
  assert.deepEqual(by("month"), [["2025-10", 1], ["2025-07", 1], ["Date unknown", 1]]);
  assert.deepEqual(by("format"), [["MD", 2], ["text/plain", 1]]);
});
