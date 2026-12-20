import type { Evidence, EvidenceCalibration } from "@savalet/contracts";

import { topicTokens } from "@savalet/policy-core";
export { topicTokens };

function finiteScore(score: number | null | undefined): number | undefined {
  return typeof score === "number" && Number.isFinite(score) ? score : undefined;
}

export function assessEvidenceCalibration(
  query: string,
  evidences: readonly Evidence[],
): EvidenceCalibration {
  if (evidences.length === 0) return { level: "none", matched_docs: 0, reason: "no_results" };

  const terms = [...topicTokens(query.slice(0, 500))];
  const docs = new Set<string>();
  let topScore: number | undefined;
  let strong = false;
  for (const evidence of evidences) {
    const scores = evidence.score_breakdown;
    const score = finiteScore(evidence.score) ?? finiteScore(scores?.rerank_score) ?? finiteScore(scores?.fused_score);
    if (score !== undefined) topScore = topScore === undefined ? score : Math.max(topScore, score);
    const titleTerms = topicTokens([evidence.title, evidence.heading].join(" ").slice(0, 600));
    const bodyTerms = topicTokens((evidence.text ?? "").slice(0, 3200));
    const titleMatches = terms.filter((term) => titleTerms.has(term)).length;
    const matches = terms.filter((term) => titleTerms.has(term) || bodyTerms.has(term)).length;
    if (matches > 0 && evidence.doc_id) docs.add(evidence.doc_id);
    if (terms.length === 0) continue;

    const coverage = matches / terms.length;
    const titleCoverage = titleMatches / terms.length;
    const rerank = finiteScore(scores?.rerank_score);
    const vector = finiteScore(scores?.vector_score);
    // Fusion ranks do not have the same meaning as cosine or reranker scores.
    const semanticScore = rerank ?? vector ?? (scores === undefined && score !== undefined && score <= 1 ? score : 0);
    const supported = (score === undefined || score > 0) && (rerank === undefined || rerank >= 0.2);
    if (
      (supported && titleCoverage >= 0.6) ||
      (supported && matches >= 2 && coverage >= 0.65) ||
      (coverage >= 0.4 && (semanticScore >= 0.7 || (rerank === undefined && (score ?? 0) >= 2)))
    ) strong = true;
  }

  return {
    level: strong ? "strong" : "weak",
    ...(topScore !== undefined ? { top_score: topScore } : {}),
    matched_docs: docs.size,
    reason: strong ? "relevant_evidence" : docs.size > 0 ? "partial_overlap" : "no_query_overlap",
  };
}

export function buildCalibrationGuidance(
  calibration: EvidenceCalibration,
  strictGrounding: boolean,
): string {
  if (strictGrounding || calibration.level === "none") return "";
  return calibration.level === "strong"
    ? "证据校准：紧扣相关本地证据作答，并用 [ev_xxx] 标注依据。"
    : "证据校准：召回片段仅作微弱或局部线索；若用通识补充，自然交代本地资料未覆盖的内容，切勿把牵强片段当作事实。";
}
