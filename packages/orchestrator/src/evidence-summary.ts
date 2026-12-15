import type {
  Evidence,
  EvidenceLocator,
  EvidenceSummary,
  RouteKind,
} from "@savalet/contracts";
import { redactText } from "@savalet/policy-core";

/**
 * 交付前的证据摘要构造。
 *
 * `Answer.evidences` 只允许包含已通过终审、且与当前 `visible_scopes` 兼容的证据；
 * 这里再做一次作用域复核与脱敏，避免调用方漏掉边界检查。
 */

export const MAX_EVIDENCE_EXCERPT_CHARS = 400;
export const MAX_EVIDENCE_TITLE_CHARS = 200;
export const MAX_EVIDENCE_SUMMARIES = 8;

/** 绝对路径判定：盘符、UNC、根路径、家目录缩写与 file: 协议。 */
const ABSOLUTE_PATH_PATTERN = /^(?:[A-Za-z]:|\\\\|\/|~[\\/]|~$|file:)/i;

/**
 * 站外证据只在 WEB_SEARCH 与 AGENT_LOOP 中作为不可信资料使用（绝不混入 LOCAL_RAG/直出）；
 * 本地证据必须落在当前请求的 `visible_scopes` 内。
 */
export function evidenceVisibleForRoute(
  evidence: Evidence,
  visibleScopes: readonly string[],
  route: RouteKind,
): boolean {
  if (evidence.source_type === "web") {
    return (
      (route === "WEB_SEARCH" || route === "AGENT_LOOP") &&
      evidence.visibility === "external-untrusted"
    );
  }
  return visibleScopes.includes(evidence.visibility);
}

/** 只保留相对路径与 http(s) URL；绝对路径直接丢弃，避免泄露服务器目录结构。 */
export function sanitizeEvidenceLocator(locator: EvidenceLocator | undefined): EvidenceLocator {
  const result: EvidenceLocator = {};
  if (!locator || typeof locator !== "object") return result;

  if (typeof locator.workspace_id === "string" && locator.workspace_id.trim().length > 0) {
    result.workspace_id = locator.workspace_id.trim().slice(0, 128);
  }

  if (typeof locator.path === "string") {
    const path = locator.path.trim();
    if (path.length > 0 && !ABSOLUTE_PATH_PATTERN.test(path) && !path.includes("\u0000")) {
      result.path = redactText(path).slice(0, 400);
    }
  }

  for (const key of ["start_line", "end_line"] as const) {
    const value = locator[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      result[key] = value;
    }
  }

  if (typeof locator.url === "string" && locator.url.trim().length > 0) {
    try {
      const parsed = new URL(locator.url.trim());
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        result.url = parsed.toString().slice(0, 2048);
      }
    } catch {
      // 非法 URL 不进入摘要，避免把可疑字符串透给前端。
    }
  }

  return result;
}

function clip(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * 依据终审通过的 `evidence_ids` 构造摘要；未通过校验、超出作用域或重复的证据一律跳过。
 */
export function buildEvidenceSummaries(
  collected: readonly Evidence[],
  approvedIds: readonly string[],
  visibleScopes: readonly string[],
  route: RouteKind,
): EvidenceSummary[] {
  const approved = new Set(
    (Array.isArray(approvedIds) ? approvedIds : []).filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    ),
  );
  if (approved.size === 0) return [];

  const summaries: EvidenceSummary[] = [];
  const seen = new Set<string>();
  for (const evidence of Array.isArray(collected) ? collected : []) {
    if (!evidence || typeof evidence !== "object") continue;
    const evidenceId = evidence.evidence_id;
    if (typeof evidenceId !== "string" || evidenceId.length === 0) continue;
    if (!approved.has(evidenceId) || seen.has(evidenceId)) continue;
    if (typeof evidence.doc_id !== "string") continue;
    if (!evidenceVisibleForRoute(evidence, visibleScopes, route)) continue;
    seen.add(evidenceId);

    const title =
      typeof evidence.title === "string" && evidence.title.length > 0
        ? evidence.title
        : "(无标题)";
    const text = typeof evidence.text === "string" ? evidence.text : "";
    const summary: EvidenceSummary = {
      evidence_id: evidenceId,
      doc_id: evidence.doc_id,
      // 契约中的 SourceType 与 EvidenceSourceType 取值一致，这里按运行时原值透出。
      source_type: evidence.source_type as EvidenceSummary["source_type"],
      title: clip(redactText(title), MAX_EVIDENCE_TITLE_CHARS),
      excerpt: clip(redactText(text), MAX_EVIDENCE_EXCERPT_CHARS),
      locator: sanitizeEvidenceLocator(evidence.locator),
      visibility: evidence.visibility,
      ...(typeof evidence.score === "number" && Number.isFinite(evidence.score)
        ? { score: evidence.score }
        : {}),
    };
    summaries.push(summary);
    if (summaries.length >= MAX_EVIDENCE_SUMMARIES) break;
  }
  return summaries;
}
