import type { Evidence, RequestContext, RouteDecision } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import type { PromptEnvelope, UsageMeter } from "@savalet/llm-gateway";
import { loadUserProfilePrefix } from "../profile-context.ts";
import { buildEvidenceSummaries } from "../evidence-summary.ts";
import { reviewAnswer, parseModelAnswer } from "../review.ts";
import {
  MARKDOWN_ANSWER_INSTRUCTION,
  MAX_PROMPT_EVIDENCE,
  buildSessionHistoryEnvelopeParts,
  buildSystemRules,
  errorCode,
  extractiveOutcome,
  formatEvidenceList,
  generateWithTrace,
  isEvidenceLike,
  locationLabel,
  safeLabel,
  sanitizeReasoning,
  traceStep,
  truncate,
  uniqueStrings,
  urlsMatch,
  versionFor,
} from "../shared.ts";
import type { OrchestratorDeps, RouteOutcome } from "../types.ts";

/** 去掉提问框架词，尽量给检索器一个短而具体的查询。 */
export function buildSearchQuery(message: string): string {
  const original = typeof message === "string" ? message.trim() : "";
  let cleaned = original
    .replace(/^(请问|请|麻烦|帮我|我想|想|能不能|可以)+/g, " ")
    .replace(/(这篇文章|该文章|这个文件|该文件|这个函数|这个模块|这段代码|这个类|这篇|这个)/g, " ")
    .replace(/(总结|概括|摘要|提炼|解释|介绍|说明|分析|查找|搜索|检索|定位|一下)/g, " ")
    .replace(
      /(讲了什么|说了什么|写的是什么|主要内容|核心内容|是什么意思|是什么|有什么|有哪些|怎么样|怎么|如何|为什么|吗|呢|吧)/g,
      " ",
    )
    .replace(/[？?！!。；;，,、：:]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) cleaned = original;
  return cleaned.slice(0, 120);
}

export async function handleLocalRag(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  decision: RouteDecision,
  meter: UsageMeter,
): Promise<RouteOutcome> {
  const scopes = effectiveVisibleScopes(ctx);
  const workspaceId = ctx.location?.workspace_id;
  const warnings: string[] = [];
  const collected = new Map<string, Evidence>();

  const searchQuery = buildSearchQuery(ctx.message);
  let hits: Evidence[] = [];
  try {
    const result = await traceStep(
      deps,
      {
        tool_name: "ipc.searchIndex",
        label: "检索知识库",
        summary: `关键词：${searchQuery}`,
        result_summary: (value) =>
          `命中 ${Array.isArray(value.hits) ? value.hits.length : 0} 条`,
        preview: (value) =>
          (Array.isArray(value.hits) ? value.hits : [])
            .slice(0, 3)
            .map((evidence) => {
              const title =
                typeof evidence?.title === "string" ? evidence.title : "(无标题)";
              return `[${typeof evidence?.evidence_id === "string" ? evidence.evidence_id : "?"}] ${title}`;
            })
            .join("\n"),
      },
      () =>
        deps.ipc.searchIndex({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          query: searchQuery,
          mode: "hybrid",
          top_k: 6,
        }),
    );
    hits = (Array.isArray(result.hits) ? result.hits : []).filter(
      (evidence): evidence is Evidence =>
        isEvidenceLike(evidence) &&
        evidence.source_type !== "web" &&
        scopes.includes(evidence.visibility),
    );
  } catch (error) {
    warnings.push(`SEARCH_FAILED:${safeLabel(errorCode(error))}`);
  }

  const pageMatch = hits.find((evidence) =>
    urlsMatch(evidence.locator?.url, ctx.location?.page_url),
  );
  const ordered = pageMatch
    ? [pageMatch, ...hits.filter((evidence) => evidence !== pageMatch)]
    : hits;
  for (const evidence of ordered) {
    collected.set(evidence.evidence_id, evidence);
  }

  const primary = pageMatch ?? hits[0];
  const span =
    typeof primary?.locator?.start_line === "number" &&
    typeof primary?.locator?.end_line === "number"
      ? primary.locator.end_line - primary.locator.start_line
      : 0;
  const shouldSlice =
    Boolean(primary) &&
    Boolean(primary?.doc_id) &&
    (Boolean(pageMatch) ||
      (typeof primary?.text === "string" && primary.text.length > 1800) ||
      span > 80);

  if (primary && shouldSlice) {
    const startLine = Math.max(1, primary.locator?.start_line ?? 1);
    const requestedEnd =
      typeof primary.locator?.end_line === "number"
        ? primary.locator.end_line + 60
        : startLine + 139;
    const endLine = Math.max(startLine, Math.min(startLine + 179, requestedEnd));
    try {
      const slice = await traceStep(
        deps,
        {
          tool_name: "ipc.sliceDocument",
          label: "精读原文切片",
          summary: `${primary.doc_id} L${startLine}-${endLine}`,
          result_summary: (value) =>
            `读取 ${Math.max(0, endLine - startLine + 1)} 行${
              value.truncated ? "（已截断）" : ""
            }`,
          preview: (value) => value.evidence?.text ?? "",
        },
        () =>
          deps.ipc.sliceDocument({
            visible_scopes: scopes,
            doc_id: primary.doc_id,
            start_line: startLine,
            end_line: endLine,
          }),
      );
      if (
        isEvidenceLike(slice.evidence) &&
        slice.evidence.source_type !== "web" &&
        scopes.includes(slice.evidence.visibility)
      ) {
        collected.set(slice.evidence.evidence_id, slice.evidence);
      }
    } catch {
      warnings.push(`SLICE_UNAVAILABLE:${safeLabel(primary.doc_id)}`);
    }
  }

  const evidences = [...collected.values()].slice(0, MAX_PROMPT_EVIDENCE);
  if (evidences.length === 0) {
    return {
      text: "当前可见范围内未检索到相关证据，未调用模型生成回答。",
      evidence_ids: [],
      content_version: "none",
      warnings: uniqueStrings([...warnings, "NO_EVIDENCE_FOUND"]),
    };
  }
  if (!deps.llm) {
    return extractiveOutcome(evidences, [...warnings, "LLM_GATEWAY_NOT_CONFIGURED"], "none", {
      visible_scopes: scopes,
      route: "LOCAL_RAG",
    });
  }

  const profilePrefix = await loadUserProfilePrefix(ctx, deps, warnings);
  const { checkpointPrefix, history } = buildSessionHistoryEnvelopeParts(ctx);
  const envelope: PromptEnvelope = {
    stable_prefix: [
      ...buildSystemRules(ctx.viewer.role),
      ...profilePrefix,
      MARKDOWN_ANSWER_INSTRUCTION,
      ...checkpointPrefix,
    ],
    ...(history.length > 0 ? { history } : {}),
    dynamic_suffix: [
      `请求时间：${ctx.received_at}`,
      `当前位置：${redactText(locationLabel(ctx))}`,
      `证据列表：\n${formatEvidenceList(evidences)}`,
      `用户问题：${ctx.message}`,
    ],
  };
  const response = await generateWithTrace(
    deps.llm,
    deps,
    envelope,
    decision.budget,
    meter,
    warnings,
  );
  if (!response) {
    return extractiveOutcome(evidences, warnings, "none", {
      visible_scopes: scopes,
      route: "LOCAL_RAG",
    });
  }

  const reasoning = sanitizeReasoning(response.reasoning);
  const parsed = parseModelAnswer(
    response.text,
    evidences.map((evidence) => evidence.evidence_id),
  );
  if (parsed.text.trim().length === 0) {
    warnings.push("EMPTY_MODEL_RESPONSE");
    return {
      ...extractiveOutcome(evidences, warnings, "none", {
        visible_scopes: scopes,
        route: "LOCAL_RAG",
      }),
      ...(reasoning.length > 0 ? { reasoning } : {}),
    };
  }

  const review = reviewAnswer({
    text: parsed.text,
    route: "LOCAL_RAG",
    claimed_evidence_ids: parsed.evidence_ids,
    collected_evidence: evidences,
    visible_scopes: scopes,
  });
  return {
    text: review.text,
    evidence_ids: review.evidence_ids,
    ...(review.evidence_ids.length > 0
      ? { evidences: buildEvidenceSummaries(evidences, review.evidence_ids, scopes, "LOCAL_RAG") }
      : {}),
    ...(reasoning.length > 0 ? { reasoning } : {}),
    content_version: versionFor(review.evidence_ids, evidences, "none"),
    warnings: uniqueStrings([...warnings, ...review.warnings]),
  };
}
