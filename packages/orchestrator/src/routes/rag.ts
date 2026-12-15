import { webAvailable } from "../web-intent.ts";
import type { Evidence, RequestContext, RouteDecision } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import type { GatewayResponse, GatewayToolSpec, PromptEnvelope, UsageMeter } from "@savalet/llm-gateway";
import { budgetForRoute, isSmallTalkMessage } from "@savalet/router";
import {
  EMPTY_OWNER_PROFILE_CONTEXT,
  expandOwnerQueryWithAliases,
  isOwnerPersonalStatement,
  loadOwnerProfileContext,
  type LoadedOwnerProfileContext,
} from "../profile-context.ts";
import { assessEvidenceCalibration, buildCalibrationGuidance } from "../calibration.ts";
import { renderEvidenceAnnotations } from "../evidence-annotations.ts";
import { buildEvidenceSummaries } from "../evidence-summary.ts";
import { buildTemporalVersionCue, enrichEvidenceTimestamps } from "../temporal-context.ts";
import { reviewAnswer, parseModelAnswer } from "../review.ts";
import {
  MARKDOWN_ANSWER_INSTRUCTION,
  MAX_PROMPT_EVIDENCE,
  applyHarnessBudget,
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
import { handleAgentLoop } from "./agent-loop.ts";

const WORK_ESCALATION_TOOL: GatewayToolSpec = {
  name: "switch_to_work",
  description:
    "仅当主人当前的任务需要工作区工具时调用：列出目录或文件、读取尚未检索到的本地文件、多步跨文档研读，或受控创建/编辑 .md、.txt 笔记。普通聊天、寒暄或已有证据足以回答时直接作答。Work 模式禁止执行 Shell 和运行代码脚本，遇到此类请求应直接拒绝，禁止切换。",
  parameters: {
    type: "object",
    properties: { reason: { type: "string", description: "需要调用工作区工具的简短原因" } },
    required: ["reason"],
    additionalProperties: false,
  },
};

const WORK_ESCALATION_OPTIONS = { tools: [WORK_ESCALATION_TOOL], deferTextForToolCall: true };
type ConversationMode = "small_talk" | "follow_up" | "general_fallback";

function isSecretQuery(message: string): boolean {
  return /(?:\.env|密钥|数据库密码|id_rsa|private\s*key)/i.test(message);
}

function canAutoEscalateToWork(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  mode?: ConversationMode,
): boolean {
  return ctx.viewer.role === "owner" &&
    ctx.interaction_mode !== "work" &&
    ctx.strict_grounding !== true &&
    deps.allowWorkEscalation !== false &&
    Boolean(deps.llm) &&
    mode !== "small_talk" &&
    !(mode === "follow_up" && /例子|举例|一句话|简短|口语化/.test(ctx.message)) &&
    !isSecretQuery(ctx.message);
}

function conversationGuidance(ctx: RequestContext, deps: OrchestratorDeps): string[] {
  if (ctx.viewer.role !== "owner" || ctx.strict_grounding || ctx.message.length > 72 ||
      deps.harnessConfig?.tone === "deep" || deps.harnessConfig?.tone === "academic" ||
      /详细|深入|展开|举.{0,2}(?:几|两|三|多个|\d+).{0,5}例|多个例子|完整|长文|分步|写代码|逐步|不要举例|不用举例/.test(ctx.message)) return [];
  if (/举.{0,15}例|给.{0,6}例子|来个例子/.test(ctx.message) && isConversationalFollowUp(ctx))
    return ["本轮只讲一个贴近日常的例子，点明它与上文的对应关系就结束。不要第二个例子、方案清单或额外建议。"];
  if (/^(?:什么是|怎么理解|如何理解|请解释)|是什么[呢啊?？。]*$/.test(ctx.message))
    return ["默认用一两小段讲清当前概念，约 150 字。若有举例偏好，用一个短例子。除非用户要求，不扩展到相关概念、解决方案或面试知识点。"];
  return [];
}

async function loadCapabilityNotes(ctx: RequestContext, deps: OrchestratorDeps): Promise<readonly string[]> {
  if (ctx.viewer.role !== "owner") return [];
  const needsWorkspace = !!ctx.location?.workspace_id ||
    /工具|能力|你(?:能|可以|会)|权限|工作区|文件|目录|笔记|项目|读写|保存|导出|创建|修改|写入|生成|编辑|代码|实现/.test(ctx.message);
  const tools = needsWorkspace ? await (deps.agentLoopNotes?.(ctx).catch(() => []) ?? []) : [];
  return [...tools, webAvailable(ctx, deps)
    ? "联网检索由系统单独调度，本轮没有网页结果。不要声称无法联网，也不要假装已查过或给出未经核实的最新排名。"
    : "本轮未启用联网检索，不承诺能立即上网。"];
}

async function maybeEscalateToWork(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  meter: UsageMeter,
  start: number,
  response: GatewayResponse,
  warnings: string[],
  evidences: readonly Evidence[],
): Promise<RouteOutcome | undefined> {
  const call = response.tool_calls?.find(({ tool_name }) => tool_name === WORK_ESCALATION_TOOL.name);
  if (!call) return undefined;

  const rawReason = call.arguments?.reason;
  const reason = (typeof rawReason === "string" ? redactText(rawReason).trim().slice(0, 120) : "") ||
    "需要调用工作区工具继续处理";
  await traceStep(deps, {
    tool_name: "mode.switch_to_work",
    summary: reason,
    result_summary: () => "已转入 Work 工具循环",
  }, async () => ({ reason }));
  const workDecision = applyHarnessBudget({
    route: "AGENT_LOOP",
    reason: "Chat 临时升档至 Work：" + reason,
    planner: "model",
    needs_web: false,
    budget: budgetForRoute("AGENT_LOOP"),
  }, deps.harnessConfig);
  deps.onTrace?.({
    type: "route",
    route: "AGENT_LOOP",
    reason: workDecision.reason,
    model_tier: workDecision.budget.model_tier,
  });
  // LOCAL_RAG and AGENT_LOOP both require the knowledge.search entry policy.
  const outcome = await handleAgentLoop(ctx, deps, workDecision, meter, start, {
    escalationReason: reason,
    initialEvidences: evidences,
  });
  return {
    ...outcome,
    warnings: uniqueStrings([...warnings, ...outcome.warnings]),
    escalated_to_work: true,
    escalation_reason: reason,
  };
}

/**
 * 判断问题是否强依赖本地具体文件/私密配置：
 * 此类请求在本地检索 0 命中时绝不可降级为通用知识自由发挥，避免编造不存在的本地文档或泄露敏感信息。
 */
export function isStrictLocalFileQuery(message: string): boolean {
  const text = typeof message === "string" ? message.trim() : "";
  if (text.length === 0) return false;
  if (isSecretQuery(text)) {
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

const FOLLOW_UP_REACTION_PATTERN =
  /^(?:感觉|我觉得|我感觉|我猜|看来|听起来|好像|似乎|确实|有道理|很有道理|不太认同|不对吧|但是|不过|可是|那(?:这个|这样|它|岂不是|也就是说)|这样(?:的话|看来)|也就是说|换句话说|展开(?:说说|讲讲)|详细(?:说说|讲讲)|能举个例子|举(?:个|一个|两|几|一|现实|生活|中|的|具体|实际|简单|小){0,12}例|给个例子|再通俗|通俗点|白话一点|你觉得|你怎么看|为什么这么说|具体指什么|还有吗|然后呢|继续|说得对|确实如此|确实是|嗯[，,。！!]?|i\s+feel|i\s+think|sounds\s+like|makes\s+sense|fair\s+enough|wait\b|but\s+|so\s+basically|can\s+you\s+elaborate|give\s+me\s+an\s+example|what\s+do\s+you\s+think|why\s+is\s+that)/i;

const EXPLICIT_LOOKUP_INTENT_PATTERN =
  /(查一下|搜一下|检索|找一下|翻一下|看看(?:书房|博客|文章|笔记|库)|原文|引用|哪篇|有没有写|有没有提到|给我找|列出|目录|文件)/;

/**
 * 判断本轮是否为顺着上文展开的短观点反馈/追问（非严格取证模式且存在历史轮次）：
 * 此类消息往往不包含新检索词，强行触发关键词检索只会召回无关噪声片段并诱发生硬类比。
 */
export function isConversationalFollowUp(ctx: RequestContext): boolean {
  if (ctx.strict_grounding === true) return false;
  const recent = ctx.session_window?.recent_messages;
  if (!Array.isArray(recent) || recent.length < 2) return false;
  const text = typeof ctx.message === "string" ? ctx.message.trim() : "";
  if (text.length === 0 || text.length > 64) return false;
  if (isStrictLocalFileQuery(text)) return false;
  if (EXPLICIT_LOOKUP_INTENT_PATTERN.test(text)) return false;
  if (/^(?:这次|这轮|刚才|上面)?(?:回答)?(?:太长了|太啰嗦了|太学术了|太复杂了)?[，, ]*(?:请|再|说得|讲得)?(?:简洁|精简|简短|详细|通俗|口语化|自然|轻松)(?:一?点|一些|些)(?:吧|就好)?[。！!]*$/.test(text)) return true;
  if (/^(?:这次|本轮|这回|这条)?(?:不要|不用|别|无需)(?:再)?(?:举例|用例子|类比|展开|列举|解释|给代码)|^(?:请|再)?(?:只)?用一句话(?:说|讲|解释)/.test(text)) return true;
  return FOLLOW_UP_REACTION_PATTERN.test(text);
}

function buildZeroTokenGreeting(role: "owner" | "guest", strictGrounding: boolean): string {
  if (role === "guest") {
    if (strictGrounding) {
      return "你好！当前站点已开启「仅限知识库内回答」严格模式。你可以直接问我某篇公开文章的核心要点、按主题检索公开内容，或查看最近更新了哪些文章。";
    }
    return "你好！我是这个站点的知识助手 Savalet（知侍）。你可以直接聊想法、问某篇公开文章的要点，或让我帮你按主题找文章。";
  }
  if (strictGrounding) {
    return "你好！当前已开启「仅限知识库内回答」严格模式。你可以直接围绕已挂载目录或附件提问；如需日常闲聊或模型通识拓展，可先在输入框左下角关闭该开关。";
  }
  return "你好！我是你的本地知识助手 Savalet（知侍），随时可以聊想法、查本地资料或一起推进手头的任务。";
}

async function generateConversationalAnswer(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  decision: RouteDecision,
  meter: UsageMeter,
  start: number,
  warnings: string[],
  mode: ConversationMode,
  scopes: string[],
  preloadedProfile?: LoadedOwnerProfileContext,
): Promise<RouteOutcome> {
  const role: "owner" | "guest" = ctx.viewer.role === "owner" ? "owner" : "guest";
  if (!deps.llm) {
    return {
      text:
        mode === "small_talk"
          ? buildZeroTokenGreeting(role, false)
          : "当前可见范围内未检索到相关证据，且尚未配置可用语言模型。",
      evidence_ids: [],
      content_version: "none",
      warnings: uniqueStrings([
        ...warnings,
        ...(mode === "small_talk" ? [] : ["NO_EVIDENCE_FOUND", "LLM_GATEWAY_NOT_CONFIGURED"]),
      ]),
    };
  }

  // `loadOwnerProfileContext` 内部对非 owner 固定返回空结构，确保公开访客零画像泄漏。
  const ownerProfile = preloadedProfile ?? (await loadOwnerProfileContext(ctx, deps, warnings));
  const capabilityNotes = (mode === "small_talk" || (mode === "follow_up" && !canAutoEscalateToWork(ctx, deps, mode))) && !/(能做什么|可以做什么|会什么|怎么用你)/.test(ctx.message)
    ? [] : await loadCapabilityNotes(ctx, deps);
  const canEscalate = canAutoEscalateToWork(ctx, deps, mode);
  const { checkpointPrefix, history, attachmentsSuffix } = buildSessionHistoryEnvelopeParts(ctx);
  const modeGuidance =
    mode === "small_talk"
      ? "当前为日常聊天，未检索知识库。问候和致谢简短回应即可。分享心情时先回应具体感受，别急着列建议或猜测原因。分享兴趣时顺着话题交流，不声称已记住或订阅。遵循本轮口吻要求，不提画像或证据，不编造 [ev_xxx] 编号。"
      : mode === "follow_up"
        ? "当前是用户顺着上文展开的观点交流或追问，未重复检索无关的本地文档。若用户纠正了表达方式，优先按本轮要求重答，不声称已永久记住。仅当追问例子时，从熟悉的具体场景讲起，对应到刚才的问题，不先重复定义。紧扣历史对话自然交流，不强拉无关文档或编造 [ev_xxx] 编号。"
        : "当前知识库中未检索到直接相关的记录。若上下文附带了临时附件请直接基于附件回答；否则直接基于你的知识自然、清晰地作答即可——不必在开头套用「未在知识库中找到记录」这类刻板模板，仅当用户明显在找某份具体文章或本地文件时再自然带一句暂未收录。严禁编造任何 [ev_xxx] 编号或假装读过未提供的文件。";

  const envelope: PromptEnvelope = {
    stable_prefix: [
      ...buildSystemRules(role, { strict_grounding: false }),
      ...ownerProfile.core_prefix,
      modeGuidance,
      MARKDOWN_ANSWER_INSTRUCTION,
      ...checkpointPrefix,
    ],
    ...(history.length > 0 ? { history } : {}),
    dynamic_suffix: [
      ...ownerProfile.domain_suffix,
      ...attachmentsSuffix,
      ...capabilityNotes,
      ...conversationGuidance(ctx, deps),
      `请求时间：${ctx.received_at}`,
      `当前位置：${redactText(locationLabel(ctx))}`,
      ...(mode === "general_fallback" ? ["知识库检索结果：0 条命中"] : []),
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
    canEscalate ? WORK_ESCALATION_OPTIONS : undefined,
  );
  if (!response) {
    return {
      text:
        mode === "small_talk"
          ? buildZeroTokenGreeting(role, false)
          : "当前可见范围内未检索到相关证据，且模型调用失败，请稍后重试。",
      evidence_ids: [],
      content_version: "none",
      warnings: uniqueStrings([...warnings, ...(mode === "small_talk" ? [] : ["NO_EVIDENCE_FOUND"])]),
    };
  }

  if (canEscalate) {
    const escalated = await maybeEscalateToWork(ctx, deps, meter, start, response, warnings, []);
    if (escalated) return escalated;
  }

  const reasoning = sanitizeReasoning(response.reasoning);
  const parsed = parseModelAnswer(response.text, [], { allowFallback: false });
  const candidateText = parsed.text.trim().length > 0 ? parsed.text : response.text.trim();
  const review = reviewAnswer({
    text: candidateText,
    route: "LOCAL_RAG",
    claimed_evidence_ids: parsed.evidence_ids,
    collected_evidence: [],
    visible_scopes: scopes,
  });

  return {
    text: review.text.length > 0 ? review.text : buildZeroTokenGreeting(role, false),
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
  start: number,
): Promise<RouteOutcome> {
  const scopes = effectiveVisibleScopes(ctx);
  const workspaceId = ctx.location?.workspace_id;
  const warnings: string[] = [];
  const collected = new Map<string, Evidence>();
  const isOwner = ctx.viewer.role === "owner";
  const strictGrounding = ctx.strict_grounding === true;

  if (isSecretQuery(ctx.message)) {
    return {
      text: "当前无法提供密钥或私密配置内容。",
      evidence_ids: [],
      content_version: "none",
      warnings: ["NO_EVIDENCE_FOUND"],
    };
  }

  // 纯日常问候/闲聊：跳过无意义的知识库关键词检索；开启严格仅限知识库模式或无模型时走 0 Token 导览，否则主人与访客均自然互动。
  if (isSmallTalkMessage(ctx.message) || isOwnerPersonalStatement(ctx)) {
    if (strictGrounding || !deps.llm) {
      return {
        text: isOwnerPersonalStatement(ctx)
          ? "明白了。你可以在用户画像中查看和管理已确认的偏好与草稿。"
          : buildZeroTokenGreeting(isOwner ? "owner" : "guest", strictGrounding),
        evidence_ids: [],
        content_version: "none",
        warnings: [],
      };
    }
    return generateConversationalAnswer(ctx, deps, decision, meter, start, warnings, "small_talk", scopes);
  }

  // 顺着上文展开的短观点交流/追问（非严格模式）：跳过低信噪比关键词检索，避免无关噪声把对话带偏。
  if (!strictGrounding && deps.llm && isConversationalFollowUp(ctx)) {
    return generateConversationalAnswer(ctx, deps, decision, meter, start, warnings, "follow_up", scopes);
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

  // 仅对主人加载个人画像（单次调用同时提供检索词简称扩展 + 会话核心前缀 + 场景增量；访客绝不触碰）
  const ownerProfile = isOwner
    ? await loadOwnerProfileContext(ctx, deps, warnings)
    : EMPTY_OWNER_PROFILE_CONTEXT;

  const baseSearchQuery = buildSearchQuery(ctx.message);
  const searchQuery = isOwner
    ? expandOwnerQueryWithAliases(baseSearchQuery, ownerProfile.active_aliases)
    : baseSearchQuery;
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
  // The slice is a follow-up read and has no retrieval score of its own.
  const calibration = assessEvidenceCalibration(baseSearchQuery, ordered.slice(0, promptEvidenceCap));
  const { checkpointPrefix, history, attachmentsSuffix } = buildSessionHistoryEnvelopeParts(ctx);
  if (evidences.length === 0) {
    const hasAttachedContext = isOwner && attachmentsSuffix.length > 0;
    const strictLocalFile = isStrictLocalFileQuery(ctx.message);
    // A local miss can enter Work when the caller supplies its workspace runtime.
    const canExploreWorkspace = Boolean(deps.tools) && canAutoEscalateToWork(ctx, deps);
    if (
      deps.llm &&
      (hasAttachedContext || (!strictGrounding && (!strictLocalFile || canExploreWorkspace)))
    ) {
      const fallback = await generateConversationalAnswer(
        ctx, deps, decision, meter, start, warnings, "general_fallback", scopes, ownerProfile,
      );
      return fallback.escalated_to_work ? fallback : { ...fallback, calibration };
    }
    const reasonText = strictGrounding
      ? "当前已开启「仅限知识库内回答」，在可见范围内未检索到相关证据，未调用模型生成回答。"
      : strictLocalFile
        ? isOwner
          ? "当前可见知识库内未检索到对应本地文档或记录，未调用模型生成回答。请确认目录已挂载并扫描，或更换关键词重试。"
          : "当前公开范围内未检索到对应文章或文件，未调用模型生成回答。"
        : "当前可见范围内未检索到相关证据，未调用模型生成回答。";
    return {
      text: reasonText,
      calibration,
      evidence_ids: [],
      content_version: "none",
      warnings: uniqueStrings([...warnings, "NO_EVIDENCE_FOUND"]),
    };
  }
  if (!deps.llm) {
    return {
      ...extractiveOutcome(evidences, [...warnings, "LLM_GATEWAY_NOT_CONFIGURED"], "none", {
        visible_scopes: scopes, route: "LOCAL_RAG",
      }),
      calibration,
    };
  }

  const capabilityNotes = await loadCapabilityNotes(ctx, deps);
  const canEscalate = canAutoEscalateToWork(ctx, deps);
  const [temporalEvidences, { block: annotationBlock, hasCorrection }] = await Promise.all([
    enrichEvidenceTimestamps(ctx, deps, evidences),
    renderEvidenceAnnotations(ctx, deps, evidences),
  ]);
  const temporalCue = buildTemporalVersionCue(temporalEvidences, hasCorrection);
  const calibrationCue = buildCalibrationGuidance(calibration, strictGrounding);
  const evidenceBlock = strictGrounding
    ? `证据列表：\n${formatEvidenceList(temporalEvidences, promptEvidenceCap)}`
    : `以下是知识库自动召回的候选参考片段（可能包含无关噪声；仅采纳真正有助于回答当前问题的片段并用 [ev_xxx] 标注，无关或牵强的片段请直接静默忽略）：\n${formatEvidenceList(temporalEvidences, promptEvidenceCap)}`;
  const envelope: PromptEnvelope = {
    stable_prefix: [
      ...buildSystemRules(ctx.viewer.role, { strict_grounding: strictGrounding }),
      ...ownerProfile.core_prefix,
      MARKDOWN_ANSWER_INSTRUCTION,
      ...checkpointPrefix,
    ],
    ...(history.length > 0 ? { history } : {}),
    dynamic_suffix: [
      ...ownerProfile.domain_suffix,
      ...attachmentsSuffix,
      ...capabilityNotes,
      ...conversationGuidance(ctx, deps),
      `请求时间：${ctx.received_at}`,
      `当前位置：${redactText(locationLabel(ctx))}`,
      evidenceBlock,
      ...(calibrationCue ? [calibrationCue] : []),
      ...(annotationBlock ? [annotationBlock] : []),
      ...(temporalCue ? [temporalCue] : []),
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
    canEscalate ? WORK_ESCALATION_OPTIONS : undefined,
  );
  if (!response) {
    return {
      ...extractiveOutcome(evidences, warnings, "none", { visible_scopes: scopes, route: "LOCAL_RAG" }),
      calibration,
    };
  }

  if (canEscalate) {
    const escalated = await maybeEscalateToWork(ctx, deps, meter, start, response, warnings, temporalEvidences);
    if (escalated) return escalated;
  }

  const reasoning = sanitizeReasoning(response.reasoning);
  const parsed = parseModelAnswer(
    response.text,
    evidences.map((evidence) => evidence.evidence_id),
    { allowFallback: strictGrounding },
  );
  if (parsed.text.trim().length === 0) {
    warnings.push("EMPTY_MODEL_RESPONSE");
    return {
      calibration,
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
    calibration,
    evidence_ids: review.evidence_ids,
    ...(review.evidence_ids.length > 0
      ? { evidences: buildEvidenceSummaries(evidences, review.evidence_ids, scopes, "LOCAL_RAG") }
      : {}),
    ...(reasoning.length > 0 ? { reasoning } : {}),
    content_version: versionFor(review.evidence_ids, evidences, "none"),
    warnings: uniqueStrings([...warnings, ...review.warnings]),
  };
}
