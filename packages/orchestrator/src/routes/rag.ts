import type { Evidence, RequestContext, RouteDecision } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import type { PromptEnvelope, UsageMeter } from "@savalet/llm-gateway";
import { isSmallTalkMessage } from "@savalet/router";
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

/**
 * 判断问题是否强依赖本地具体文件/私密配置：
 * 此类请求在本地检索 0 命中时绝不可降级为通用知识自由发挥，避免编造不存在的本地文档或泄露敏感信息。
 */
export function isStrictLocalFileQuery(message: string): boolean {
  const text = typeof message === "string" ? message.trim() : "";
  if (text.length === 0) return false;
  if (/(\.env|密钥|数据库密码|私密密钥|id_rsa|private\s*key)/i.test(text)) {
    return true;
  }
  if (
    /(?:^|[\s「《"'`（(\u4e00-\u9fa5])(?:[A-Za-z0-9_./-]+\.(?:md|mdx|txt|py|ts|tsx|js|jsx|rs|json|ya?ml|toml|pdf|docx|xlsx|pptx|tex|ipynb|sql|sh)|(?:notes|docs|src|crates|packages)\/[A-Za-z0-9_./-]+)/i.test(
      text,
    )
  ) {
    return true;
  }
  if (
    /(?:我的(?:笔记|文档|知识库|代码库|目录|文章|博客|文件|工作区|日记)|本地(?:笔记|文档|文件|目录|代码|仓库)|这篇文章|该文章|这篇笔记|这个文件|该文件|我(?:昨天|上次|之前|刚才)(?:写|记|存)的)/.test(
      text,
    )
  ) {
    return true;
  }
  return false;
}

function buildZeroTokenGreeting(role: "owner" | "guest", strictGrounding: boolean): string {
  if (role === "guest") {
    return "你好！我是这个站点的知识助手 Savalet（知侍）。你可以直接问我某篇文章的核心要点、按主题检索公开内容，或查看最近更新了哪些文章。";
  }
  if (strictGrounding) {
    return "你好！当前已开启「仅限知识库内回答」严格模式。你可以直接围绕已挂载目录或附件提问；如需日常闲聊或模型通识拓展，可先在输入框左下角关闭该开关。";
  }
  return "你好！我是你的本地知识助手 Savalet（知侍），随时可以聊想法、查本地资料或一起推进手头的任务。";
}

async function generateOwnerConversationalAnswer(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  decision: RouteDecision,
  meter: UsageMeter,
  warnings: string[],
  mode: "small_talk" | "general_fallback",
  scopes: string[],
): Promise<RouteOutcome> {
  if (!deps.llm) {
    return {
      text:
        mode === "small_talk"
          ? buildZeroTokenGreeting("owner", false)
          : "当前可见范围内未检索到相关证据，且尚未配置可用语言模型。",
      evidence_ids: [],
      content_version: "none",
      warnings: uniqueStrings([
        ...warnings,
        ...(mode === "small_talk" ? [] : ["NO_EVIDENCE_FOUND", "LLM_GATEWAY_NOT_CONFIGURED"]),
      ]),
    };
  }

  const profilePrefix = await loadUserProfilePrefix(ctx, deps, warnings);
  const { checkpointPrefix, history } = buildSessionHistoryEnvelopeParts(ctx);
  const modeGuidance =
    mode === "small_talk"
      ? "当前为本地主人的日常问候或轻松互动，未执行知识库检索。请自然、简洁、有温度地回应对方，不要机械提及“证据”或编造任何 [ev_xxx] 编号。"
      : "当前本地知识库检索命中 0 条直接相关文档，且主人未开启「仅限知识库内回答」严格限制。若上下文中含有用户刚上传的临时附件请直接基于附件作答；否则请先用极简短的一句如实说明「未在当前本地知识库中找到直接记录，以下基于通用知识为你解答」，再清晰、有深度地正面解答。严禁编造任何 [ev_xxx] 证据编号，严禁假装读过本地文件。";

  const envelope: PromptEnvelope = {
    stable_prefix: [
      ...buildSystemRules("owner"),
      ...profilePrefix,
      modeGuidance,
      MARKDOWN_ANSWER_INSTRUCTION,
      ...checkpointPrefix,
    ],
    ...(history.length > 0 ? { history } : {}),
    dynamic_suffix: [
      `请求时间：${ctx.received_at}`,
      `当前位置：${redactText(locationLabel(ctx))}`,
      ...(mode === "general_fallback" ? ["本地知识库检索结果：0 条命中"] : []),
      `用户消息：${ctx.message}`,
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
    return {
      text:
        mode === "small_talk"
          ? buildZeroTokenGreeting("owner", false)
          : "当前可见范围内未检索到相关证据，且模型调用失败，请稍后重试。",
      evidence_ids: [],
      content_version: "none",
      warnings: uniqueStrings([...warnings, ...(mode === "small_talk" ? [] : ["NO_EVIDENCE_FOUND"])]),
    };
  }

  const reasoning = sanitizeReasoning(response.reasoning);
  const parsed = parseModelAnswer(response.text, []);
  const candidateText = parsed.text.trim().length > 0 ? parsed.text : response.text.trim();
  const review = reviewAnswer({
    text: candidateText,
    route: "LOCAL_RAG",
    claimed_evidence_ids: parsed.evidence_ids,
    collected_evidence: [],
    visible_scopes: scopes,
  });

  return {
    text: review.text.length > 0 ? review.text : buildZeroTokenGreeting("owner", false),
    evidence_ids: [],
    ...(reasoning.length > 0 ? { reasoning } : {}),
    content_version: "none",
    warnings: uniqueStrings([
      ...warnings,
      ...review.warnings,
      ...(mode === "general_fallback" ? ["GENERAL_KNOWLEDGE_FALLBACK"] : []),
    ]),
  };
}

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
  const isOwner = ctx.viewer.role === "owner";
  const strictGrounding = !isOwner || ctx.strict_grounding === true;

  // 纯日常问候/闲聊：跳过无意义的知识库关键词检索，公开访客走 0 Token 导览，主人直接自然互动。
  if (isSmallTalkMessage(ctx.message)) {
    if (!isOwner || strictGrounding) {
      return {
        text: buildZeroTokenGreeting(isOwner ? "owner" : "guest", strictGrounding),
        evidence_ids: [],
        content_version: "none",
        warnings: [],
      };
    }
    return generateOwnerConversationalAnswer(ctx, deps, decision, meter, warnings, "small_talk", scopes);
  }

  const ragCfg = deps.ragConfig;
  const effectiveTopK = Math.max(1, Math.min(30, Math.floor(ragCfg?.top_k ?? 6)));
  const effectiveMode = ragCfg?.search_mode ?? "hybrid";
  const effectiveAdjacent = Math.max(0, Math.min(3, Math.floor(ragCfg?.adjacent_chunks ?? 0)));
  const effectiveVectorWeight = ragCfg?.rrf_vector_weight;
  const effectiveVectorMin = ragCfg?.vector_min_score;
  const effectivePerDocCap = ragCfg?.max_chunks_per_doc;
  const wantsRerank = Boolean(deps.rerank) && (ragCfg?.rerank_enabled ?? true);
  const fetchTopK = wantsRerank
    ? Math.min(50, Math.max(effectiveTopK * 3, 18))
    : effectiveTopK;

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
          mode: effectiveMode,
          top_k: fetchTopK,
          ...(effectiveAdjacent > 0 ? { adjacent_chunks: effectiveAdjacent } : {}),
          ...(typeof effectiveVectorWeight === "number"
            ? { rrf_vector_weight: effectiveVectorWeight }
            : {}),
          ...(typeof effectiveVectorMin === "number"
            ? { vector_min_score: effectiveVectorMin }
            : {}),
          ...(typeof effectivePerDocCap === "number" && effectivePerDocCap > 0
            ? { max_chunks_per_doc: effectivePerDocCap }
            : {}),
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

  if (wantsRerank && deps.rerank && hits.length > 1) {
    try {
      const rerankRes = await traceStep(
        deps,
        {
          tool_name: "rag.rerank",
          label: "重排候选片段",
          summary: `${hits.length} 条候选 → Top ${effectiveTopK}`,
          result_summary: (value) =>
            value.reranked
              ? `重排完成（${value.status.model} · ${value.status.elapsed_ms ?? 0}ms）`
              : value.status.status === "degraded"
                ? "重排降级（保留原始排序）"
                : "未触发重排",
        },
        () =>
          deps.rerank!({
            query: ctx.message,
            hits,
            top_k: effectiveTopK,
            enabled: true,
          }),
      );
      hits = rerankRes.hits.filter(
        (evidence): evidence is Evidence =>
          isEvidenceLike(evidence) &&
          evidence.source_type !== "web" &&
          scopes.includes(evidence.visibility),
      );
      if (rerankRes.status.status === "degraded") {
        warnings.push("RERANK_DEGRADED");
      }
    } catch {
      warnings.push("RERANK_DEGRADED");
      hits = hits.slice(0, effectiveTopK);
    }
  } else if (hits.length > effectiveTopK) {
    hits = hits.slice(0, effectiveTopK);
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
  const hasAdjacentAlready = Boolean(primary?.context_before || primary?.context_after);
  const shouldSlice =
    Boolean(primary) &&
    Boolean(primary?.doc_id) &&
    (Boolean(pageMatch) ||
      (!hasAdjacentAlready &&
        ((typeof primary?.text === "string" && primary.text.length > 1800) || span > 80)));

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

  const promptEvidenceCap = Math.min(30, Math.max(MAX_PROMPT_EVIDENCE, effectiveTopK));
  const evidences = [...collected.values()].slice(0, promptEvidenceCap);
  if (evidences.length === 0) {
    const hasAttachedContext =
      typeof ctx.session_window?.summary === "string" &&
      ctx.session_window.summary.includes("--- 临时附件 #");
    // 1) 主人附带了本轮临时附件，或 2) 本地主人未开启严格模式且非强本地文件/密钥查询 -> 允许平滑调用模型作答。
    if (
      isOwner &&
      deps.llm &&
      (hasAttachedContext || (!strictGrounding && !isStrictLocalFileQuery(ctx.message)))
    ) {
      return generateOwnerConversationalAnswer(
        ctx,
        deps,
        decision,
        meter,
        warnings,
        "general_fallback",
        scopes,
      );
    }
    const reasonText =
      isOwner && ctx.strict_grounding === true
        ? "当前已开启「仅限知识库内回答」，在可见范围内未检索到相关证据，未调用模型生成回答。"
        : isOwner && isStrictLocalFileQuery(ctx.message)
          ? "当前可见知识库内未检索到对应本地文档或记录，未调用模型生成回答。请确认目录已挂载并扫描，或更换关键词重试。"
          : "当前可见范围内未检索到相关证据，未调用模型生成回答。";
    return {
      text: reasonText,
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
      `证据列表：\n${formatEvidenceList(evidences, promptEvidenceCap)}`,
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
