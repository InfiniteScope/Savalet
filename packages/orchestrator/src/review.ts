import type { Evidence, EvidenceSummary, RouteKind } from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";
import { buildEvidenceSummaries, evidenceVisibleForRoute } from "./evidence-summary.ts";
import { alignCitations } from "./claim-attribution.ts";
import { isRecord, safeLabel, uniqueStrings } from "./shared.ts";

export interface ReviewAnswerInput {
  text: string;
  route: RouteKind;
  claimed_evidence_ids: string[];
  collected_evidence: Evidence[];
  visible_scopes: string[];
  single_fact?: boolean;
}

export interface ReviewAnswerResult {
  ok: boolean;
  text: string;
  evidence_ids: string[];
  blocked_evidence_ids: string[];
  warnings: string[];
}

/**
 * 对一组候选证据执行与回答正文相同的终审，并返回脱敏后的摘要。
 * 供零模型直出路径使用，确保 `Answer.evidences` 不绕过作用域校验。
 */
export function reviewEvidenceSummaries(input: {
  route: RouteKind;
  claimed_evidence_ids: readonly string[];
  collected_evidence: readonly Evidence[];
  visible_scopes: readonly string[];
}): EvidenceSummary[] {
  const review = reviewAnswer({
    text: "",
    route: input.route,
    claimed_evidence_ids: [...input.claimed_evidence_ids],
    collected_evidence: [...input.collected_evidence],
    visible_scopes: [...input.visible_scopes],
  });
  return buildEvidenceSummaries(
    input.collected_evidence,
    review.evidence_ids,
    input.visible_scopes,
    input.route,
  );
}

function replaceEvidenceId(text: string, evidenceId: string): string {
  const escaped = evidenceId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp("\\[" + escaped + "\\]|\\b" + escaped + "\\b", "g"), "[unverified-evidence]");
}

export function extractEvidenceIds(text: string): string[] {
  const matches = typeof text === "string" ? text.match(/\bev_[A-Za-z0-9_-]+\b/g) : null;
  return matches ? uniqueStrings(matches) : [];
}

export function isEvidenceAbstention(raw: string, sources: readonly string[] = [], singleFact = false): boolean {
  const text = raw.replace(/\[?\bev_[A-Za-z0-9_-]+\b\]?/g, "").trim();
  if (text.length > 320 || /但|不过|然而|另(?:外|一)|根据.+(?:为|是)[:：]?\s*[A-Z0-9]|\b(?:but|however)\b/i.test(text)) return false;
  const missing = /(?:没有|未能|未|没)(?:在.{0,32}中)?(?:明确|找到|查到|检索到|发现|给出|提供|提到|记录|列出|包含|注明|写明|说明|提及|相关依据|依据|证据|足够|(?:联系)?电话|手机|邮箱|号码|地址|写|查出|公开)|(?:无法|不能)(?:确认|确定|核实|查证|回答)|资料不足|无相关(?:资料|依据)|\b(?:not (?:found|provided|specified|mentioned)|(?:could not|cannot|unable to|couldn't) (?:find|confirm|determine)|no (?:evidence|information|record))\b/i;
  // A negative statement quoted from the source is itself evidence. A claim
  // that a field was missing from the retrieved material needs no background citation.
  const negative = text.match(/(?:未|没有)(?:提供|安排|开设|包含|设立|开放)[\p{L}\d]{1,24}/u)?.[0];
  if (negative && sources.some(source => source.includes(negative))) return false;
  // A single missing field is sometimes followed by a list of nearby, unrelated facts.
  // Keep the citations on partial answers to multi-part questions.
  if (singleFact && /^(?:现有|当前|这些|检索到的)?(?:通知|材料|文档|资料|片段|记录|笔记)(?:中|里|内)?(?:没有|未找到|没查到|没提到|未提到|未提及)/.test(text) &&
      /[，。：；]\s*(?:现有|当前)?(?:通知|材料|文档|资料|片段|记录|笔记)?(?:中|里|内)?(?:只|仅)(?:写了|列了|提到|说了|查到)/.test(text)) return true;
  const parts = text.split(/[。！？；\n]|[.!?]\s+/).map(s => s.trim()).filter(Boolean);
  return parts.some(s => missing.test(s)) && parts.every(s =>
    missing.test(s) || /^(?:请|可以补充|建议提供|如有|如果|仅限知识库|please\b)/i.test(s));
}

/**
 * 交付前强制终审：
 *
 * 1. 回答引用的 `evidence_id` 必须在本次检索/工具收集中真实存在；
 * 2. 证据 `visibility` 必须与当前请求的 `visible_scopes` 兼容（站外 web 证据仅在 WEB_SEARCH 中例外）；
 * 3. 正文中未通过校验的引用标记会被替换为 `[unverified-evidence]`。
 */
export function reviewAnswer(input: ReviewAnswerInput): ReviewAnswerResult {
  const warnings: string[] = [];
  const blocked: string[] = [];
  const approved: string[] = [];
  const visibleScopes = Array.isArray(input.visible_scopes) ? input.visible_scopes : [];
  const route = input.route;
  let text = typeof input.text === "string" ? input.text : "";

  const collectedById = new Map<string, Evidence[]>();
  for (const evidence of Array.isArray(input.collected_evidence) ? input.collected_evidence : []) {
    if (!isEvidenceLike(evidence)) continue;
    const existing = collectedById.get(evidence.evidence_id) ?? [];
    existing.push(evidence);
    collectedById.set(evidence.evidence_id, existing);
  }

  const approvedSet = new Set<string>();
  const claimed = Array.isArray(input.claimed_evidence_ids)
    ? uniqueStrings(input.claimed_evidence_ids)
    : [];
  for (const evidenceId of claimed) {
    const entries = collectedById.get(evidenceId);
    if (!entries || entries.length === 0) {
      warnings.push(`HALLUCINATED_EVIDENCE:${safeLabel(evidenceId)}`);
      continue;
    }
    if (entries.every((evidence) => evidenceVisibleForRoute(evidence, visibleScopes, route))) {
      if (!approvedSet.has(evidenceId)) {
        approvedSet.add(evidenceId);
        approved.push(evidenceId);
      }
    } else {
      blocked.push(safeLabel(evidenceId));
      warnings.push(`EVIDENCE_SCOPE_FORBIDDEN:${safeLabel(evidenceId)}`);
    }
  }

  // 正文里直接写出的引用也要核验；真实且可见的引用自动补入 evidence_ids。
  for (const evidenceId of extractEvidenceIds(text)) {
    if (approvedSet.has(evidenceId)) continue;
    const entries = collectedById.get(evidenceId);
    if (entries && entries.length > 0) {
      if (entries.every((evidence) => evidenceVisibleForRoute(evidence, visibleScopes, route))) {
        approvedSet.add(evidenceId);
        approved.push(evidenceId);
        continue;
      }
      blocked.push(safeLabel(evidenceId));
      warnings.push(`EVIDENCE_SCOPE_FORBIDDEN_CITATION:${safeLabel(evidenceId)}`);
      text = replaceEvidenceId(text, evidenceId);
      continue;
    }
    warnings.push(`HALLUCINATED_EVIDENCE_CITATION:${safeLabel(evidenceId)}`);
    text = replaceEvidenceId(text, evidenceId);
  }

  if ((route === "LOCAL_RAG" || route === "AGENT_LOOP") && approved.length &&
      isEvidenceAbstention(text, approved.flatMap(id => (collectedById.get(id) ?? []).map(ev => ev.text)), input.single_fact)) {
    // A refusal is not supported by the nearest background paragraphs. Keep
    // scope/hallucination checks above, but remove both inline and fallback IDs.
    text = text.replace(/\[?\bev_[A-Za-z0-9_-]+\b\]?/g, "").replace(/[（(【]\s*[）)】]/g, "").trim();
    approved.length = 0;
  } else if ((route === "LOCAL_RAG" || route === "AGENT_LOOP") && approved.length && text) {
    const passages = new Map<string,Evidence>();
    for (const id of approved) {
      const rows = collectedById.get(id);
      if (rows?.length === 1 && rows[0]!.source_type !== "web" &&
          typeof rows[0]!.text === "string" && rows[0]!.text.trim()) {
        passages.set(id, rows[0]!);
      }
    }
    const alignment = alignCitations(text, passages);
    if (alignment?.pending || alignment?.corrected) {
      text = alignment.text;
      const retained = new Set(extractEvidenceIds(text));
      // The same ID may still support a separate claim elsewhere.
      for (let i = approved.length - 1; i >= 0; i--) {
        const id = approved[i]!;
        if (alignment.removed.has(id) && !retained.has(id)) approved.splice(i,1);
      }
      if (alignment.pending) warnings.push("CITATION_REVIEW_PENDING");
    }
  }

  return {
    ok: warnings.length === 0,
    text: redactText(text),
    evidence_ids: approved,
    blocked_evidence_ids: uniqueStrings(blocked),
    warnings: uniqueStrings(warnings),
  };
}

export interface ParsedModelAnswer {
  text: string;
  evidence_ids: string[];
}

function decodeJsonStringLiteral(raw: string): string {
  let output = "";
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index] as string;
    if (character !== "\\") {
      output += character;
      continue;
    }
    index += 1;
    const next = raw[index];
    if (next === undefined) break;
    switch (next) {
      case "n":
        output += "\n";
        break;
      case "r":
        output += "\r";
        break;
      case "t":
        output += "\t";
        break;
      case "b":
        output += "\b";
        break;
      case "f":
        output += "\f";
        break;
      case '"':
        output += '"';
        break;
      case "\\":
        output += "\\";
        break;
      case "/":
        output += "/";
        break;
      case "u": {
        const hex = raw.slice(index + 1, index + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          output += String.fromCharCode(Number.parseInt(hex, 16));
          index += 4;
        }
        break;
      }
      default:
        output += next;
        break;
    }
  }
  return output;
}

/**
 * 截断 JSON 容错：模型因输出上限被截断时，安全提取 `"answer"` / `"text"` 字符串字面量，
 * 绝不把裸 `{"answer": "..."` 原样展示给用户。
 */
function recoverTruncatedAnswer(text: string): string | null {
  const prefix = /^\s*\{\s*"(?:answer|text)"\s*:\s*"/.exec(text);
  if (!prefix) return null;

  let raw = "";
  const start = prefix[0].length;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index] as string;
    if (character === "\\") {
      raw += character;
      if (index + 1 < text.length) {
        raw += text[index + 1] as string;
        index += 1;
      }
      continue;
    }
    if (character === '"') break;
    raw += character;
  }

  const recovered = decodeJsonStringLiteral(raw);
  return recovered.trim().length > 0 ? recovered : null;
}

export interface ParseModelAnswerOptions {
  /** 仅用于显式传入已查证来源的调用方。检索候选不等于引用。 */
  allowFallback?: boolean;
}

/** 兼容纯 JSON、```json 围栏、截断 JSON 恢复以及普通文本 + [ev_x] 引用。 */
export function parseModelAnswer(
  raw: string,
  fallbackEvidenceIds: readonly string[] = [],
  options: ParseModelAnswerOptions = {},
): ParsedModelAnswer {
  const allowFallback = options.allowFallback === true;
  const fallbackIds = allowFallback ? fallbackEvidenceIds.slice(0, 3) : [];
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) return { text: "", evidence_ids: [] };

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  const startIndex = unfenced.indexOf("{");
  const endIndex = unfenced.lastIndexOf("}");
  if (startIndex >= 0 && endIndex > startIndex) {
    try {
      const parsed: unknown = JSON.parse(unfenced.slice(startIndex, endIndex + 1));
      if (isRecord(parsed)) {
        const hasAnswerField = "answer" in parsed || "text" in parsed;
        const answer =
          typeof parsed.answer === "string"
            ? parsed.answer
            : typeof parsed.text === "string"
              ? parsed.text
              : "";
        const ids = Array.isArray(parsed.evidence_ids)
          ? uniqueStrings(
              parsed.evidence_ids.filter((value): value is string => typeof value === "string"),
            )
          : [];
        if (hasAnswerField) {
          const inlineIds = extractEvidenceIds(answer);
          const evidenceIds =
            ids.length > 0
              ? ids
              : inlineIds.length > 0
                ? inlineIds
                : fallbackIds;
          return { text: answer, evidence_ids: evidenceIds };
        }
      }
    } catch {
      // 不是合法 JSON，先尝试截断恢复，再回退为普通文本解析。
    }
  }

  const recovered = recoverTruncatedAnswer(unfenced);
  if (recovered !== null) {
    const inlineIds = extractEvidenceIds(recovered);
    return {
      text: recovered,
      evidence_ids: inlineIds.length > 0 ? inlineIds : fallbackIds,
    };
  }

  const inlineIds = extractEvidenceIds(unfenced);
  return {
    text: unfenced,
    evidence_ids: inlineIds.length > 0 ? inlineIds : fallbackIds,
  };
}

function isEvidenceLike(value: unknown): value is Evidence {
  if (!isRecord(value)) return false;
  return (
    typeof value.evidence_id === "string" &&
    value.evidence_id.length > 0 &&
    typeof value.doc_id === "string" &&
    typeof value.source_type === "string" &&
    typeof value.visibility === "string"
  );
}
