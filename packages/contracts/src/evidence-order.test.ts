import assert from "node:assert/strict";
import test from "node:test";
import type { Evidence } from "./types.ts";
import { containsReference, exactReference, orderEvidence } from "./evidence-order.ts";

function hit(id: string, text: string): Evidence {
  return {
    evidence_id: id, doc_id: id, source_type: "article", source_id: id, title: id,
    locator: { workspace_id: "team", path: "docs/" + id + ".md" },
    visibility: "ws:team", text, content_version: id,
  };
}

test("only exact references qualify for a lexical shortcut", () => {
  const item = hit("case", "ISSUE-107 本周修复");
  assert.equal(exactReference("查一下 ISSUE-10 的进度"), undefined);
  assert.equal(exactReference("REPORT.md"), "report.md");
  assert.equal(exactReference("ISSUE-107"), "issue-107");
  assert.equal(containsReference(item, "issue-10"), false);
  assert.equal(containsReference(item, "issue-107"), true);
  assert.equal(containsReference(item, "case.md"), true);
  const other = hit("second", "ISSUE-10");
  assert.deepEqual(orderEvidence("ISSUE-10", [item, other]), [other, item]);
});

test("active revisions supersede obsolete siblings only for the same collection and topic", () => {
  const old = hit("old", "# 安全规范旧版\n已废止");
  const current = hit("new", "# 安全规范修订\n现行版本");
  const other = hit("other", "# 财务规范修订\n现行版本");
  const foreign = { ...current, locator: { workspace_id: "another" } };
  const input = [old, other, foreign, current];
  assert.deepEqual(orderEvidence("规范", input), [current, other, foreign, old]);
  assert.deepEqual(orderEvidence("对比历史规范", input), [old, other, foreign, current]);
  const privateItem = { ...current, visibility: "ws:private" };
  assert.deepEqual(orderEvidence("规范", [old, privateItem]), [old, privateItem]);
});

test("a literal outside the selected workspace cannot short-circuit a scoped hybrid search", async () => {
  const { searchWithReference } = await import("./evidence-order.ts");
  const params = { mode: "hybrid" as const, query: "case.md", visible_scopes: ["ws:team"], workspace_id: "team", top_k: 8 };
  let calls = 0;
  const result = await searchWithReference({
    async searchIndex(request) {
      assert.deepEqual(request.visible_scopes, params.visible_scopes);
      assert.equal(request.workspace_id, params.workspace_id);
      calls++;
      return { hits: request.mode === "lexical"
        ? [{ ...hit("case", ""), locator: { workspace_id: "other", path: "case.md" } }]
        : [hit("correct", "")] };
    },
  }, params);
  assert.equal(calls, 2);
  assert.equal(result.hits[0]?.doc_id, "correct");
});
