import type { Evidence, RequestContext, RouteDecision } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import type { PromptEnvelope, UsageMeter } from "@savalet/llm-gateway";
import { loadUserProfilePrefix } from "../profile-context.ts";
import { buildEvidenceSummaries } from "../evidence-summary.ts";
import { parseModelAnswer, reviewAnswer } from "../review.ts";
import {
  MARKDOWN_ANSWER_INSTRUCTION,
  MAX_PROMPT_EVIDENCE,
  buildSessionHistoryEnvelopeParts,
  buildSystemRules,
  errorCode,
  evidenceSummary,
  formatEvidenceList,
  generateWithTrace,
  isEvidenceLike,
  safeLabel,
  sanitizeReasoning,
  traceStep,
  uniqueStrings,
  versionFor,
} from "../shared.ts";
import type { OrchestratorDeps, RouteOutcome, WebEvidenceBatch, WebSearchSource } from "../types.ts";
import { buildSearchQuery } from "./rag.ts";

function isSafeExternalHttpUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length === 0) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (host === "::1" || host === "0.0.0.0" || host === "::") return false;
  if (
    /^::ffff:(127\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host)
  ) {
    return false;
  }
  if (/^127\./.test(host) || /^10\./.test(host) || /^169\.254\./.test(host)) return false;
  if (/^192\.168\./.test(host)) return false;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return false;
  if (/^(fc|fd|fe80)/i.test(host)) return false;
  return true;
}

function topicsFromMessage(message: string): string[] {
  const cleaned = buildSearchQuery(message);
  const topics = cleaned
    .split(/[\s，,、；;]+/)
    .map((topic) => topic.trim())
    .filter((topic) => topic.length >= 2)
    .slice(0, 5);
  return topics.length > 0 ? topics : [message.slice(0, 120)];
}

async function resolveWebSearch(
  source: WebSearchSource | undefined,
  ctx: RequestContext,
  deps: OrchestratorDeps,
): Promise<WebEvidenceBatch> {
  if (source) {
    if (typeof source === "function") {
      return await source(ctx);
    }
    if (typeof source.search === "function") {
      return await source.search(ctx);
    }
    return { evidences: [] };
  }
  if (deps.webTools) {
    const topics = topicsFromMessage(ctx.message);
    try {
      return await traceStep(
        deps,
        {
          tool_name: "webTools",
          label: "站外联网检索",
          summary: topics.join(" / ").slice(0, 120),
          result_summary: (value) =>
            `站外结果 ${Array.isArray(value.evidences) ? value.evidences.length : 0} 条`,
          preview: (value) =>
            (Array.isArray(value.evidences) ? value.evidences : [])
              .slice(0, 3)
              .map((evidence) => evidence.title ?? evidence.locator?.url ?? "")
              .join("\n"),
        },
        () => deps.webTools!.searchRelated(ctx, topics),
      );
    } catch (error) {
      return { evidences: [], warnings: [`WEB_SEARCH_PROVIDER_FAILED:${safeLabel(errorCode(error))}`] };
    }
  }
  return { evidences: [] };
}

export async function handleWebSearch(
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
  try {
    const local = await traceStep(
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
            .map((evidence) => `[${evidence.evidence_id}] ${evidence.title ?? ""}`)
            .join("\n"),
      },
      () =>
        deps.ipc.searchIndex({
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          query: searchQuery,
          mode: "hybrid",
          top_k: 3,
        }),
    );
    for (const evidence of Array.isArray(local.hits) ? local.hits : []) {
      if (
        isEvidenceLike(evidence) &&
        evidence.source_type !== "web" &&
        scopes.includes(evidence.visibility)
      ) {
        collected.set(evidence.evidence_id, evidence);
      }
    }
  } catch {
    warnings.push("LOCAL_FEATURE_SEARCH_FAILED");
  }

  const localEvidences = [...collected.values()];
  const batch = await resolveWebSearch(deps.webSearch, ctx, deps);
  const webEvidences: Evidence[] = [];
  if (!deps.webSearch && !deps.webTools) warnings.push("WEB_TOOLS_NOT_CONFIGURED");
  const providerWarnings = batch && Array.isArray(batch.warnings) ? batch.warnings : [];
  for (const warning of providerWarnings) {
    if (typeof warning === "string" && warning.length > 0) {
      warnings.push(redactText(warning).slice(0, 200));
    }
  }

  for (const evidence of Array.isArray(batch?.evidences) ? batch.evidences : []) {
    if (!isEvidenceLike(evidence)) continue;
    if (evidence.source_type !== "web" || evidence.visibility !== "external-untrusted") {
      warnings.push(`WEB_EVIDENCE_REJECTED:${safeLabel(evidence.evidence_id)}`);
      continue;
    }
    if (!isSafeExternalHttpUrl(evidence.locator?.url)) {
      warnings.push(`WEB_EVIDENCE_REJECTED:${safeLabel(evidence.evidence_id)}`);
      continue;
    }
    collected.set(evidence.evidence_id, evidence);
    webEvidences.push(evidence);
  }

  if (webEvidences.length === 0) {
    const isOwner = ctx.viewer.role === "owner";
    const strictGrounding = !isOwner || ctx.strict_grounding === true;
    // 主人未开启严格模式且模型可用时，站外实时检索失败不硬拦截，改为透明标注后用通用知识/已有本地证据作答。
    if (isOwner && !strictGrounding && deps.llm) {
      const profilePrefix = await loadUserProfilePrefix(ctx, deps, warnings);
      const { checkpointPrefix, history } = buildSessionHistoryEnvelopeParts(ctx);
      const fallbackPrompt =
        localEvidences.length > 0
          ? "本次站外实时检索暂未获得可用网页结果，但已命中部分本地知识库证据。请先简短说明「站外实时检索暂不可用，以下结合本地相关证据与模型通用知识说明（非实时网页结果）」，引用本地证据时使用 [ev_xxx]，严禁伪造未提供的证据编号或虚构实时网页链接。"
          : "本次站外实时检索暂未获得可用网页结果，本地知识库也未命中直接记录。请先简短说明「站外实时检索暂未获取到结果，以下基于模型通用知识为你说明（非实时网页结果）」，再清晰、有条理地正面解答用户问题。严禁伪造任何 [ev_xxx] 证据编号或虚构实时网址。";
      const envelope: PromptEnvelope = {
        stable_prefix: [
          ...buildSystemRules("owner"),
          ...profilePrefix,
          fallbackPrompt,
          MARKDOWN_ANSWER_INSTRUCTION,
          ...checkpointPrefix,
        ],
        ...(history.length > 0 ? { history } : {}),
        dynamic_suffix: [
          localEvidences.length > 0
            ? `站内证据（可信）：\n${formatEvidenceList(localEvidences)}`
            : "站内证据（可信）：(无)",
          "站外实时检索结果：(未获取到可用结果)",
          `用户问题：${ctx.message}`,
        ],
      };
      const fallbackResp = await generateWithTrace(
        deps.llm,
        deps,
        envelope,
        decision.budget,
        meter,
        warnings,
      );
      if (fallbackResp) {
        const reasoning = sanitizeReasoning(fallbackResp.reasoning);
        const parsed = parseModelAnswer(
          fallbackResp.text,
          localEvidences.map((e) => e.evidence_id),
        );
        const review = reviewAnswer({
          text: parsed.text.trim().length > 0 ? parsed.text : fallbackResp.text,
          route: "WEB_SEARCH",
          claimed_evidence_ids: parsed.evidence_ids,
          collected_evidence: localEvidences,
          visible_scopes: scopes,
        });
        return {
          text: review.text,
          evidence_ids: review.evidence_ids,
          ...(review.evidence_ids.length > 0
            ? {
                evidences: buildEvidenceSummaries(
                  localEvidences,
                  review.evidence_ids,
                  scopes,
                  "WEB_SEARCH",
                ),
              }
            : {}),
          ...(reasoning.length > 0 ? { reasoning } : {}),
          content_version: versionFor(review.evidence_ids, localEvidences, "none"),
          warnings: uniqueStrings([
            ...warnings,
            ...review.warnings,
            "WEB_SEARCH_UNAVAILABLE",
            "GENERAL_KNOWLEDGE_FALLBACK",
          ]),
        };
      }
    }

    const text =
      localEvidences.length > 0
        ? `未获取到可用的站外资料。以下是当前可见范围内的相关证据：\n${evidenceSummary(localEvidences)}`
        : "本次未获取到可用的站外资料，也未在本地检索到相关证据。";
    const ids = localEvidences.slice(0, 5).map((evidence) => evidence.evidence_id);
    return {
      text: redactText(text),
      evidence_ids: ids,
      ...(ids.length > 0
        ? {
            evidences: buildEvidenceSummaries(
              localEvidences,
              ids,
              scopes,
              "WEB_SEARCH",
            ),
          }
        : {}),
      content_version: versionFor(ids, localEvidences, "none"),
      warnings: uniqueStrings([...warnings, "WEB_SEARCH_UNAVAILABLE"]),
    };
  }

  const webIds = new Set(webEvidences.map((evidence) => evidence.evidence_id));
  if (!deps.llm) {
    const text = [
      localEvidences.length > 0
        ? `站内证据（可信）：\n${evidenceSummary(localEvidences)}`
        : "站内证据（可信）：本次未检索到相关本地证据。",
      `站外资料（不可信，仅供参考）：\n${evidenceSummary(webEvidences)}`,
    ].join("\n\n");
    const combined = [...localEvidences, ...webEvidences];
    const ids = combined.slice(0, 5).map((evidence) => evidence.evidence_id);
    return {
      text: redactText(text),
      evidence_ids: ids,
      evidences: buildEvidenceSummaries(combined, ids, scopes, "WEB_SEARCH"),
      content_version: versionFor(ids, combined, "none"),
      warnings: uniqueStrings([
        ...warnings,
        "LLM_GATEWAY_NOT_CONFIGURED",
        "EXTERNAL_EVIDENCE_UNTRUSTED",
      ]),
    };
  }

  const allEvidences = [...localEvidences, ...webEvidences].slice(0, MAX_PROMPT_EVIDENCE);
  const profilePrefix = await loadUserProfilePrefix(ctx, deps, warnings);
  const { checkpointPrefix, history } = buildSessionHistoryEnvelopeParts(ctx);
  const envelope: PromptEnvelope = {
    stable_prefix: [
      ...buildSystemRules(ctx.viewer.role),
      ...profilePrefix,
      "任务：结合站内证据与站外资料回答。必须把站内证据与站外资料分栏展示；站外资料标记为不可信，只作参考，不得当作本地事实。",
      MARKDOWN_ANSWER_INSTRUCTION,
      ...checkpointPrefix,
    ],
    ...(history.length > 0 ? { history } : {}),
    dynamic_suffix: [
      localEvidences.length > 0
        ? `站内证据（可信）：\n${formatEvidenceList(localEvidences)}`
        : "站内证据（可信）：(无)",
      `站外资料（不可信，仅供参考）：\n${formatEvidenceList(webEvidences)}`,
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
    const ids = webEvidences.slice(0, 5).map((evidence) => evidence.evidence_id);
    return {
      text: redactText(`站外资料（不可信，仅供参考）：\n${evidenceSummary(webEvidences)}`),
      evidence_ids: ids,
      ...(ids.length > 0
        ? {
            evidences: buildEvidenceSummaries(webEvidences, ids, scopes, "WEB_SEARCH"),
          }
        : {}),
      content_version: versionFor(ids, allEvidences, "none"),
      warnings: uniqueStrings([...warnings, "EXTERNAL_EVIDENCE_UNTRUSTED"]),
    };
  }

  const reasoning = sanitizeReasoning(response.reasoning);
  const parsed = parseModelAnswer(
    response.text,
    allEvidences.map((evidence) => evidence.evidence_id),
  );
  if (parsed.text.trim().length === 0) {
    warnings.push("EMPTY_MODEL_RESPONSE");
    const combined = [...localEvidences, ...webEvidences];
    const ids = combined.slice(0, 5).map((evidence) => evidence.evidence_id);
    return {
      text: redactText(
        [
          localEvidences.length > 0
            ? `站内证据（可信）：\n${evidenceSummary(localEvidences)}`
            : "站内证据（可信）：本次未检索到相关本地证据。",
          `站外资料（不可信，仅供参考）：\n${evidenceSummary(webEvidences)}`,
        ].join("\n\n"),
      ),
      evidence_ids: ids,
      evidences: buildEvidenceSummaries(combined, ids, scopes, "WEB_SEARCH"),
      ...(reasoning.length > 0 ? { reasoning } : {}),
      content_version: versionFor(ids, allEvidences, "none"),
      warnings: uniqueStrings([...warnings, "EXTERNAL_EVIDENCE_UNTRUSTED"]),
    };
  }

  const review = reviewAnswer({
    text: parsed.text,
    route: "WEB_SEARCH",
    claimed_evidence_ids: parsed.evidence_ids,
    collected_evidence: allEvidences,
    visible_scopes: scopes,
  });

  const approvedWeb = review.evidence_ids
    .filter((evidenceId) => webIds.has(evidenceId))
    .map((evidenceId) => webEvidences.find((evidence) => evidence.evidence_id === evidenceId))
    .filter((evidence): evidence is Evidence => Boolean(evidence));
  let text = review.text;
  if (approvedWeb.length > 0) {
    warnings.push("EXTERNAL_EVIDENCE_UNTRUSTED");
    if (!/站外|外部/.test(text) || !/不可信/.test(text)) {
      text += `\n\n站外来源（不可信，仅供参考）：\n${approvedWeb
        .map((evidence) => {
          const url =
            typeof evidence.locator?.url === "string" ? ` (${evidence.locator.url})` : "";
          return `- [${evidence.evidence_id}] ${redactText(evidence.title)}${url}`;
        })
        .join("\n")}`;
    }
  }

  return {
    text,
    evidence_ids: review.evidence_ids,
    ...(review.evidence_ids.length > 0
      ? {
          evidences: buildEvidenceSummaries(
            allEvidences,
            review.evidence_ids,
            scopes,
            "WEB_SEARCH",
          ),
        }
      : {}),
    ...(reasoning.length > 0 ? { reasoning } : {}),
    content_version: versionFor(review.evidence_ids, allEvidences, "none"),
    warnings: uniqueStrings([...warnings, ...review.warnings]),
  };
}
