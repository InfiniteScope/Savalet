import assert from "node:assert/strict";
import test from "node:test";
import { scoreRanking, validateDataset } from "./run-retrieval.ts";

test("invalid labels, mismatched snapshots and duplicate IDs fail before starting a daemon", () => {
  const q = { qid: "q", text: "find me", qrels: { d: 1 } };
  const data = { id_to_rel: { d: "test.md" }, queries: [q] };
  validateDataset(data, ["test.md"]);
  assert.throws(() => validateDataset(data, ["test.md", "other.md"]), /docs/);
  assert.throws(() => validateDataset({ ...data, queries: [q, q] }, ["test.md"]), /duplicate/);
  assert.throws(() => validateDataset({ ...data, id_to_rel: { missing: "test.md" } }, ["test.md"]), /labels/);
});

test("linear graded nDCG, positive-only recall, unique documents and reciprocal rank", () => {
  const { ndcg, recall, mrr, empty, noRelevant } = scoreRanking(
    ["miss", "miss", "b", "a", "b"], { a: 2, b: 1, c: 1, miss: 0 },
  );
  const discount = 1 / Math.log2(3);
  assert.equal(ndcg, (discount + 1) / (2 + discount + 0.5));
  assert.deepEqual([recall, mrr, empty, noRelevant], [2 / 3, 0.5, 0, 0]);
});

test("empty lists differ from lists with no relevant result in the top ten", () => {
  assert.deepEqual(scoreRanking([], { x: 1 }), { ndcg: 0, recall: 0, mrr: 0, empty: 1, noRelevant: 1 });
  const nonempty = scoreRanking([...Array.from({ length: 10 }, (_, i) => String(i)), "x"], { x: 1 });
  assert.deepEqual(nonempty, { ndcg: 0, recall: 0, mrr: 0, empty: 0, noRelevant: 1 });
  assert.equal(scoreRanking(["a", "b"], { b: 1 }, 1).noRelevant, 1);
  assert.throws(() => scoreRanking(["a"], { a: 0 }), /positive/);
});
