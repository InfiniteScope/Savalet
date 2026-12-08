import assert from "node:assert/strict";
import test from "node:test";
import type { Evidence } from "@savalet/contracts";
import { assessEvidenceCalibration, buildCalibrationGuidance } from "./calibration.ts";

const HIT: Evidence = {
  evidence_id: "ev_1", doc_id: "doc_1", source_type: "note", source_id: "doc_1",
  title: "SQLite write-ahead logging", text: "Transactions use a write-ahead log for concurrent readers.",
  locator: {}, visibility: "owner-private", content_version: "hash",
};

test("calibration recognizes exact terms across BM25, RRF and normalized scores", () => {
  const bands: Array<Partial<Evidence>> = [
    { score: 13.4, score_breakdown: { fused_score: 13.4, lexical_rank: 1 } },
    { score: 0.016, score_breakdown: { fused_score: 0.016, lexical_rank: 2, vector_score: 0.6 } },
    { score: 0.82, score_breakdown: { fused_score: 0.016, rerank_score: 0.82 } },
    { score: 0.79 },
  ];
  for (const band of bands) {
    const result = assessEvidenceCalibration("How does SQLite write-ahead logging work?", [{ ...HIT, ...band }]);
    assert.deepEqual(result, {
      level: "strong", top_score: band.score, matched_docs: 1, reason: "relevant_evidence",
    });
  }
});

test("calibration counts unique lexical matches and rejects score-only and incidental matches", () => {
  const noise = { ...HIT, doc_id: "doc_2", title: "Weather", text: "Clouds and rain.", score: 99 };
  const incidental = { ...HIT, title: "Weather notes", text: "Metadata was saved to sqlite.", score: 0.02 };
  const result = assessEvidenceCalibration("sqlite write-ahead logging", [
    noise, incidental, { ...incidental, evidence_id: "ev_2", score: Number.NaN },
  ]);
  assert.deepEqual(result, { level: "weak", top_score: 99, matched_docs: 1, reason: "partial_overlap" });
  assert.equal(assessEvidenceCalibration("the how and what", [noise]).level, "weak");
  assert.equal(assessEvidenceCalibration("sql", [HIT]).matched_docs, 0);
  assert.equal(assessEvidenceCalibration("sqlite logging", [{
    ...HIT, score: 0.01, score_breakdown: { fused_score: 0.03, rerank_score: 0.01 },
  }]).level, "weak");
});

test("calibration handles Chinese queries, missing scores, no evidence and strict guidance", () => {
  const zh = { ...HIT, title: "向量检索原理", text: "介绍向量检索与排序" };
  const strong = assessEvidenceCalibration("请问向量检索是什么？", [zh]);
  assert.equal(strong.level, "strong");
  assert.equal(strong.top_score, undefined);
  assert.match(buildCalibrationGuidance(strong, false), /\[ev_xxx\]/);
  assert.equal(buildCalibrationGuidance(strong, true), "");
  const weak = assessEvidenceCalibration("量子计算", [zh]);
  assert.match(buildCalibrationGuidance(weak, false), /通识.*未覆盖/);
  const none = assessEvidenceCalibration("量子计算", []);
  assert.deepEqual(none, { level: "none", matched_docs: 0, reason: "no_results" });
  assert.equal(buildCalibrationGuidance(none, false), "");
});
