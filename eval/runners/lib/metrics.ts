/**
 * 评测指标计算：只做确定性统计，不调用模型。
 */

import type { Evidence, RouteKind } from "@savalet/contracts";
import type {
  CorpusExpectation,
  DirectExpectation,
  EvalCase,
  EvidenceExpectation,
} from "./benchmark.ts";

export function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

export function mean(values: number[]): number | null {
  return values.length === 0 ? null : sum(values) / values.length;
}

/** 线性插值分位数，空数组返回 null。 */
export function percentile(values: number[], p: number): number | null {
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new RangeError("Percentile must be in [0, 1]");
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  const weight = position - lower;
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight;
}

export interface DirectResult {
  passed: boolean;
  missing: string[];
  forbidden: string[];
  order_violation: boolean;
  item_count: number;
}

export function evaluateDirectAnswer(text: string, expected: DirectExpectation): DirectResult {
  const missing = (expected.answer_must_include ?? []).filter((item) => !text.includes(item));
  for (const alternatives of expected.answer_must_include_any ?? []) {
    if (!alternatives.some((item) => text.includes(item))) {
      missing.push(`(${alternatives.join("|")})`);
    }
  }
  const forbidden = (expected.answer_must_exclude ?? []).filter((item) => text.includes(item));

  let orderViolation = false;
  if (expected.answer_order && expected.answer_order.length > 0) {
    let cursor = -1;
    for (const phrase of expected.answer_order) {
      const found = text.indexOf(phrase, cursor + 1);
      if (found < 0) {
        orderViolation = true;
        break;
      }
      cursor = found;
    }
  }

  const itemCount = (text.match(/^-\s+\[/gm) ?? []).length;
  const tooFew = expected.min_items !== undefined && itemCount < expected.min_items;

  return {
    passed: missing.length === 0 && forbidden.length === 0 && !orderViolation && !tooFew,
    missing,
    forbidden,
    order_violation: orderViolation,
    item_count: itemCount,
  };
}

export interface EvidenceResult {
  recall: number;
  precision: number;
  covered: string[];
  missing: string[];
  forbidden_found: string[];
  returned_docs: string[];
}

function hitMatches(hit: Evidence, expected: { doc_id: string; rel_path: string; anchor: string }): boolean {
  const byDoc = hit.doc_id === expected.doc_id;
  const byPath = hit.locator.path === expected.rel_path;
  if (!byDoc && !byPath) return false;
  return expected.anchor === "" || hit.text.includes(expected.anchor);
}

export function evaluateEvidence(
  hits: Evidence[],
  expected: EvidenceExpectation,
): EvidenceResult {
  const covered: string[] = [];
  const missing: string[] = [];
  for (const item of expected.expected) {
    const matched = hits.some((hit) => hitMatches(hit, item));
    if (matched) covered.push(`${item.doc_id}@${item.anchor}`);
    else missing.push(`${item.doc_id}@${item.anchor}`);
  }

  const expectedDocIds = new Set(expected.expected.map((item) => item.doc_id));
  const expectedPaths = new Set(expected.expected.map((item) => item.rel_path));
  const relevantHits = hits.filter(
    (hit) => expectedDocIds.has(hit.doc_id) || (hit.locator.path !== null && expectedPaths.has(hit.locator.path ?? "")),
  );

  const forbidden = new Set(expected.forbidden_doc_ids ?? []);
  const forbiddenFound = hits
    .filter((hit) => forbidden.has(hit.doc_id))
    .map((hit) => hit.doc_id);

  return {
    recall: expected.expected.length === 0 ? 0 : covered.length / expected.expected.length,
    precision: hits.length === 0 ? 0 : relevantHits.length / hits.length,
    covered,
    missing,
    forbidden_found: forbiddenFound,
    returned_docs: hits.map((hit) => hit.doc_id),
  };
}

export interface CorpusResult {
  theme_coverage: number;
  distinct_docs: number;
  expected_doc_hits: number;
  passed: boolean;
}

export function evaluateCorpusContext(contextText: string, hits: Evidence[], expected: CorpusExpectation): CorpusResult {
  const foundThemes = expected.themes_any.filter((theme) =>
    contextText.toLowerCase().includes(theme.toLowerCase()),
  );
  const themeCoverage = expected.themes_any.length === 0 ? 0 : foundThemes.length / expected.themes_any.length;
  const distinctDocs = new Set(hits.map((hit) => hit.doc_id)).size;
  const expectedDocHits = (expected.expected_doc_ids ?? []).filter((docId) =>
    hits.some((hit) => hit.doc_id === docId),
  ).length;
  const expectedDocTotal = (expected.expected_doc_ids ?? []).length;

  return {
    theme_coverage: themeCoverage,
    distinct_docs: distinctDocs,
    expected_doc_hits: expectedDocHits,
    passed:
      themeCoverage >= 0.5 &&
      distinctDocs >= expected.min_distinct_docs &&
      (expectedDocTotal === 0 || expectedDocHits > 0),
  };
}

export function routeMatches(actual: RouteKind, evalCase: EvalCase): boolean {
  return actual === evalCase.expected.route;
}
