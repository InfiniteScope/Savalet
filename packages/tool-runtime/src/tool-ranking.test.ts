import assert from "node:assert/strict";
import test from "node:test";
import { ToolIndex } from "./tool-ranking.ts";

test("one local edit can recover a description, never an exact selection or a tool-result instruction", () => {
  const labels = [
    { name: "catalog", description: "Urban gardening" },
    { name: "harbor", description: "Check departure and berthing dates" },
  ];
  const index = new ToolIndex(labels);
  const near = index.rank("a depatrure")[0]!;
  assert.equal(near.name, "harbor");
  assert.equal(near.exact, false);
  assert.ok(near.score > 0 && near.score < index.rank("departure")[0]!.score);
  assert.equal(index.rank("depatrure", "clue")[0]!.score, 0);
  assert.equal(index.rank("depatrure-32")[0]!.score, 0);
  assert.equal(index.rank("catalog depatrure")[0]!.name, "catalog");
  const ambiguous = new ToolIndex([...labels, { name: "history", description: "depature" }]);
  assert.equal(ambiguous.rank("depatrure")[0]!.score, 0);
});
