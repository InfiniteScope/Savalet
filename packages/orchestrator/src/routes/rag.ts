import { APPROXIMATE_MATCH_NOTE, searchForCoverage, selectCoverage, needsCoverage, containsReference, exactReference, orderEvidence } from "@savalet/contracts";
import { webAvailable } from "../web-intent.ts";
import type { Evidence, RequestContext, RouteDecision } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import type { GatewayResponse, GatewayToolSpec, PromptEnvelope, UsageMeter } from "@savalet/llm-gateway";
import { budgetForRoute, hasReplyContext, isSmallTalkMessage, referencesLocalMaterial } from "@savalet/router";
import { conversationInstruction, editsPreviousReply, type ConversationMode, type DialogueMode } from "../dialogue.ts";
import {
  EMPTY_OWNER_PROFILE_CONTEXT,
  expandOwnerQueryWithAliases,
  isOwnerPersonalStatement,
  loadOwnerProfileContext,
  type LoadedOwnerProfileContext,
} from "../profile-context.ts";
import { assessEvidenceCalibration, buildCalibrationGuidance } from "../calibration.ts";
import { renderEvidenceAnnotations } from "../evidence-annotations.ts";
import { distinctEvidenceWindows, evidenceWindow } from "../evidence-window.ts";
import { buildEvidenceSummaries } from "../evidence-summary.ts";
import { buildTemporalVersionCue, enrichEvidenceTimestamps } from "../temporal-context.ts";
import { asksForContactValue, baseFieldLabel, inspectSmallScope, labelledFact, localFactQuestion, promptCitations } from "../local-facts.ts";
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
  uniqueStrings,
  urlsMatch,
  versionFor,
} from "../shared.ts";
import type { OrchestratorDeps, RouteOutcome } from "../types.ts";
import { handleAgentLoop } from "./agent-loop.ts";

const WORK_ESCALATION_TOOL: GatewayToolSpec = {
  name: "switch_to_work",
  description:
    "仅当主人的任务需要工作区工具时调用，例如浏览目录、读取未检索到的文件、跨文档研读、受控创建或修改笔记、源码和数据文件。权限以当前工作区和启用的工具为准。普通聊天或已有证据足够时直接回答。禁止切换来执行任意命令或脚本。",
  parameters: {
    type: "object",
    properties: { reason: { type: "string", description: "需要调用工作区工具的简短原因" } },
    required: ["reason"],
    additionalProperties: false,
  },
};

const WORK_ESCALATION_OPTIONS = { tools: [WORK_ESCALATION_TOOL], deferTextForToolCall: true };

function isSecretQuery(message: string): boolean {
  return /(?:\.env|密钥|数据库密码|id_rsa|private\s*key)/i.test(message);
}

export function canAutoEscalateToWork(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  mode?: ConversationMode,
): boolean {
  return ctx.viewer.role === "owner" &&
    ctx.interaction_mode !== "work" &&
    ctx.strict_grounding !== true &&
    deps.allowWorkEscalation !== false &&
    Boolean(deps.llm) &&
    (mode === undefined || mode === "general_fallback") &&
    !isSecretQuery(ctx.message);
}

function conceptGuidance(ctx: RequestContext, deps: OrchestratorDeps): string[] {
  if (ctx.viewer.role !== "owner" || ctx.strict_grounding || deps.harnessConfig?.tone === "deep" ||
      deps.harnessConfig?.tone === "academic") return [];
  return /^(?:什么是|怎么理解|如何理解|请解释)[^，,。？！?]{1,32}[呢啊?？。]*$|^[^，,。？！?]{1,32}是什么[呢啊?？。]*$/.test(ctx.message)
    ? ["单问概念时，默认一两小段讲清。举例只需一个。用户指定的篇幅、深度、例子数量和格式优先。"]
    : [];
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
  }, deps.harnessConfig, ctx);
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
  if (isSecretQuery(text) || referencesLocalMaterial(text)) {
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

// Keep only inexpensive, high-confidence shortcuts. Less obvious reactions
// use the router's existing fast fallback rather than a second classifier.
const REACTION = /^(?:感觉|我觉得|我感觉|听起来|好像|不太认同|不对吧|那(?:这样|它|岂不是)|也就是说|换句话说|i\s+(?:feel|think)|sounds\s+like)/i;
const RESTATE = /^(?:(?:这次|这轮|这回|刚才|上面)?(?:回答)?(?:太长了|太啰嗦了|太学术了|太复杂了)?[，, ]*(?:请|再|说得|讲得)?(?:简洁|精简|简短|详细|通俗|口语化|自然|轻松)(?:一?点|一些|些)|(?:这次|本轮|这回|这条)?(?:不要|不用|别|无需)(?:再)?(?:举例|用例子|类比|展开|列举|解释|给代码)|(?:请|再)?(?:只)?用一句话|(?:能|请|再)?(?:举|给).{0,14}例|展开说说|详细讲讲|为什么这么说|具体指什么|还有吗|然后呢|继续(?:说|讲|聊)|give me an example|can you elaborate)/i;

// Short, self-contained edits to the last reply. A new subject or a request
// for evidence must still go through normal routing.
const REVISE_REPLY = /^(?:没听懂[，, ]*|我指的是第[一二三四五六七八九十\d]+(?:点|个|步)[，, ]*)?(?:那|能不能|能|可以|请)?(?:再)?(?:说人话|换个说法|换种说法|短一点|简短点|说具体点|说清楚点|用表格(?:对比|整理|列出)(?:一下)?|你确定|确定|第[一二三四五六七八九十\d]+(?:点|个|步|条|种)(?:呢|怎么做|是什么意思)|再说一遍|能举个例子|say that again|make (?:it|that) shorter|are you sure)(?:吗|吧|呢|呀)?[?？!！。.…\s]*$/i;

export function isConversationalFollowUp(ctx: RequestContext): boolean {
  if (ctx.strict_grounding || ctx.session_window?.attachments_context || !hasReplyContext(ctx)) return false;
  const text = typeof ctx.message === "string" ? ctx.message.trim() : "";
  if (!text || text.length > 64 || isStrictLocalFileQuery(text) || referencesLocalMaterial(text)) return false;
  if (/查一下|搜一下|检索|找一下|翻一下|原文|引用|哪篇|有没有写|有没有提到|给我找|列出|目录|文件|笔记|知识库|日记|文献|论文|出处|联网|网上|上网|全网|最新|搜索|查证|保存|写入|修改|运行/.test(text)) return false;
  // A short noun followed by a demonstrative refers back only if the assistant
  // actually mentioned it. Check locally without sending the noun to a planner.
  const anchor = /^([\p{L}\p{N}+#-]{2,18})(?:那[个种项步]|这[个种项步])/u.exec(text)?.[1];
  const previous = ctx.session_window?.recent_messages?.at(-1)?.content;
  const clauses = text.split(/[?？。]+/).map((part) => part.trim()).filter(Boolean);
  const edit = clauses.length > 0 && clauses.length <= 2 && clauses.every((part) => REVISE_REPLY.test(part));
  return !!(anchor && previous?.includes(anchor)) || edit || editsPreviousReply(text, previous ?? "") ||
    REACTION.test(text) || RESTATE.test(text);
}

function buildZeroTokenGreeting(role: "owner" | "guest", strictGrounding: boolean): string {
  if (strictGrounding) {
    return role === "guest"
      ? "你好，我是知侍。现在是「仅限知识库内回答」模式，我可以帮你查公开文章。"
      : "你好，我是知侍。现在是「仅限知识库内回答」模式，我会根据你的资料回答。";
  }
  return role === "guest"
    ? "你好，我是知侍。我可以帮你找公开文章。"
    : "你好，我是知侍。我可以帮你找资料。";
}

// Recognize reasoning about a supplied passage, not a request to recover a file.
function asksAboutExcerpt(message: string): boolean {
  if (/查找|搜索|检索|核对|原文在哪|打开|读取|联网|帮我查|翻一翻/.test(message)) return false;
  const [intro, passage] = message.split(/[：:]/, 2);
  if (!intro || !passage || !/笔记|记下|记录|日记|摘录|原文/.test(intro)) return false;
  const end = passage.search(/[。！？!?\n]/);
  if (end < 1 || !passage.slice(0, end).trim()) return false;
  return /(?:能否|能不能|可以|能|足以)(?:据此|由此|就)?(?:说明|证明|推断|得出|断定|推出)/.test(passage.slice(end + 1));
}

// A missing article says nothing about the assistant's identity. Clarify the
// distinction without guessing authorship or generating a claim about the file.
function missingMaterialReply(ctx: RequestContext): string {
  if (ctx.strict_grounding) return "我没找到相关依据。「仅限知识库内回答」模式下，我无法确认这一点。";
  if (/你(?:现在|就|也|到底|真的|难道){0,3}是(?:不是)?[^，。！？\n]{0,18}(?:站长|站主|博主|网站的客服|网站的作者)/.test(ctx.message)) {
    return "我是知侍，帮你读资料的搭档。网页是我参考的资料，我不负责运营。我没找到那篇文章，暂时没法核对署名。";
  }
  return ctx.viewer.role === "owner"
    ? "我没在知识库里找到这份资料。可以告诉我文件名，或贴出相关片段。"
    : "我没在公开资料里找到对应的文章。";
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
          : "还没配置对话模型，我暂时无法回答这个问题。",
      evidence_ids: [],
      content_version: "none",
      warnings: uniqueStrings([
        ...warnings,
        ...(mode === "small_talk" ? [] : ["NO_EVIDENCE_FOUND", "LLM_GATEWAY_NOT_CONFIGURED"]),
      ]),
    };
  }

  // `loadOwnerProfileContext` 内部对非 owner 固定返回空结构，确保公开访客零画像泄漏。
  const ownerProfile = preloadedProfile ?? await loadOwnerProfileContext(ctx, deps, warnings, mode === "small_talk");
  const canEscalate = canAutoEscalateToWork(ctx, deps, mode);
  const capabilityNotes = mode === "general_fallback" || (mode === "small_talk" && /能做什么|可以做什么|会什么|怎么用你|工具|联网/.test(ctx.message))
    ? await loadCapabilityNotes(ctx, deps) : [];
  const { checkpointPrefix, history, attachmentsSuffix } = buildSessionHistoryEnvelopeParts(ctx);

  const envelope: PromptEnvelope = {
    stable_prefix: [
      ...buildSystemRules(role, { strict_grounding: ctx.strict_grounding === true }),
      ...ownerProfile.core_prefix,
      conversationInstruction(mode, ctx),
      MARKDOWN_ANSWER_INSTRUCTION,
      ...checkpointPrefix,
    ],
    ...(history.length > 0 ? { history } : {}),
    dynamic_suffix: [
      ...ownerProfile.domain_suffix,
      ...attachmentsSuffix,
      ...capabilityNotes,
      ...(mode === "general_fallback" || mode === "self_contained" ? conceptGuidance(ctx, deps) : []),
      `请求时间：${ctx.received_at}`,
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
    canEscalate ? WORK_ESCALATION_OPTIONS : ctx.interaction_mode !== "work" && decision.budget.model_tier === "fast"
      ? { local_qwen_output: "text" } : undefined,
  );
  if (!response) {
    return {
      text:
        mode === "small_talk"
          ? buildZeroTokenGreeting(role, false)
          : "这次调用对话模型失败了，请稍后再试。",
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
    text: review.text || "我这次没能生成有效回答，请再试一次。",
    evidence_ids: [],
    ...(reasoning.length > 0 ? { reasoning } : {}),
    content_version: "none",
    warnings: uniqueStrings([
      ...warnings,
      ...review.warnings,
      ...(!review.text ? ["EMPTY_MODEL_RESPONSE"] : []),
      ...(mode === "general_fallback" ? ["GENERAL_KNOWLEDGE_FALLBACK"] : []),
    ]),
  };
}

/** 去掉口语提问框架词与语气助词，尽量给检索器一个短而高信噪比的查询。 */
export function buildSearchQuery(message: string): string {
  const original = typeof message === "string" ? message.trim() : "";
  let cleaned = original
    .replace(/(?:[？?。；;]\s*)(?:请|只|附|标明|给出|说明).*(?:行号|出处|来源|原文|回答|标点|格式|摘录).*$/u, "")
    .replace(/(?:是(?:谁|多少|几号|哪天|多久)|在哪(?:里|儿)?|有多少)(?=[？?。！!\s]*$)/u, "")
    .replace(/^(?:请问|请|麻烦你?|帮我|给我|替我|我想|想|能不能|可以帮我|可以|你能|你帮我|你给我)+/g, " ")
    .replace(/(?:给我|帮我|替我|麻烦你|请问|告诉我|介绍一下|介绍下|讲解一下|讲讲|说说|聊聊|看看|查一下|查一查|查查|搜一下|搜一搜|搜搜|上网|联网|网上|全网|互联网)/g, " ")
    .replace(/(这篇文章|该文章|这个文件|该文件|这个函数|这个模块|这段代码|这个类|这篇|这个)/g, " ")
    .replace(/(总结|概括|摘要|提炼|解释|介绍|说明|分析|查找|搜索|检索|定位|一下)/g, " ")
    .replace(
      /(讲了什么|说了什么|写的是什么|主要内容|核心内容|是什么意思|是什么|有什么|有哪些|怎么样|怎么|如何|为什么|吗|呢|吧|啊|呀)/g,
      " ",
    )
    .replace(/[？?！!。；;，,、：:]/g, " ")
    .replace(/(?:^|\s)下(?=\s|$)/g, " ")
    .replace(/([A-Za-z0-9])([\u4e00-\u9fa5])/g, "$1 $2")
    .replace(/([\u4e00-\u9fa5])([A-Za-z0-9])/g, "$1 $2")
    .replace(/了(?=\s|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) cleaned = original;
  return cleaned.slice(0, 120);
}

// A follow-up read of a single long paragraph can get a new evidence ID
// despite returning exactly the same passage as the ranked hit.
function repeatsHit(read: Evidence, hit: Evidence): boolean {
  return read.doc_id === hit.doc_id && read.visibility === hit.visibility &&
    read.content_version === hit.content_version &&
    read.locator?.workspace_id === hit.locator?.workspace_id &&
    read.locator?.start_line === hit.locator?.start_line &&
    read.locator?.end_line === hit.locator?.end_line &&
    read.text === hit.text && !read.context_before && !read.context_after;
}

export async function handleLocalRag(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  decision: RouteDecision,
  meter: UsageMeter,
  start: number,
  dialogue?: DialogueMode,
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

  if (dialogue === "planning" && !strictGrounding && deps.llm) {
    return generateConversationalAnswer(ctx, deps, decision, meter, start, warnings, dialogue, scopes);
  }

  if (dialogue === "attached" || (dialogue === "self_contained" && !strictGrounding)) {
    return generateConversationalAnswer(ctx, deps, decision, meter, start, warnings, dialogue, scopes);
  }

  if (dialogue === "no_lookup") {
    if (strictGrounding || !deps.llm) {
      return { text: strictGrounding ? "当前只允许依据知识库回答。按你的要求，这轮没有检索资料。" : "这轮没有检索资料，当前也没有可用的对话模型。",
        evidence_ids: [], content_version: "none", warnings: [strictGrounding ? "NO_EVIDENCE_FOUND" : "LLM_GATEWAY_NOT_CONFIGURED"] };
    }
    return generateConversationalAnswer(ctx, deps, decision, meter, start, warnings, dialogue, scopes);
  }

  // 纯日常问候/闲聊：跳过无意义的知识库关键词检索；开启严格仅限知识库模式或无模型时走 0 Token 导览，否则主人与访客均自然互动。
  if (dialogue === "small_talk" || isSmallTalkMessage(ctx.message) || isOwnerPersonalStatement(ctx)) {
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
  if (!strictGrounding && deps.llm && (dialogue === "follow_up" || isConversationalFollowUp(ctx))) {
    return generateConversationalAnswer(ctx, deps, decision, meter, start, warnings, "follow_up", scopes);
  }

  const ragCfg = deps.ragConfig;
  const effectiveTopK = Math.max(1, Math.min(30, Math.floor(ragCfg?.top_k ?? 6)));
  const effectiveMode = ragCfg?.search_mode ?? "hybrid";
  const baseSearchQuery = buildSearchQuery(ctx.message);
  const factQuestion = localFactQuestion(ctx);
  const reference = exactReference(baseSearchQuery);
  const effectiveAdjacent = Math.max(0, Math.min(3, Math.floor(ragCfg?.adjacent_chunks ?? 0)));
  const effectiveVectorWeight = ragCfg?.rrf_vector_weight;
  const effectiveVectorMin = ragCfg?.vector_min_score;
  const effectivePerDocCap = ragCfg?.max_chunks_per_doc;
  const wantsRerank = Boolean(deps.rerank) && (ragCfg?.rerank_enabled ?? true);
  const fetchTopK = wantsRerank
    ? Math.min(50, Math.max(effectiveTopK * 3, 18))
    : needsCoverage(baseSearchQuery) ? Math.min(50, effectiveTopK * 2) : effectiveTopK;

  // 仅对主人加载个人画像（单次调用同时提供检索词简称扩展 + 会话核心前缀 + 场景增量；访客绝不触碰）
  const ownerProfile = isOwner
    ? await loadOwnerProfileContext(ctx, deps, warnings)
    : EMPTY_OWNER_PROFILE_CONTEXT;

  const searchQuery = isOwner
    ? expandOwnerQueryWithAliases(baseSearchQuery, ownerProfile.active_aliases)
    : baseSearchQuery;
  let hits: Evidence[] = [];
  let approximate = false;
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
      async () => {
        const params = {
          visible_scopes: scopes,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          query: searchQuery,
          mode: effectiveMode,
          top_k: fetchTopK,
          ...(effectiveAdjacent > 0 ? { adjacent_chunks: effectiveAdjacent } : {}),
          ...(ragCfg?.parent_child_enabled ? { parent_child_enabled: true } : {}),
          ...(typeof effectiveVectorWeight === "number"
            ? { rrf_vector_weight: effectiveVectorWeight }
            : {}),
          ...(typeof effectiveVectorMin === "number"
            ? { vector_min_score: effectiveVectorMin }
            : {}),
          ...(typeof effectivePerDocCap === "number" && effectivePerDocCap > 0
            ? { max_chunks_per_doc: effectivePerDocCap }
            : {}),
        };
        // A field lookup already has a precise fallback. Do not strip an
        // alias or search unrelated words in a conversational follow-up.
        const result = await searchForCoverage(deps.ipc, params, reference, effectiveTopK, () =>
          !factQuestion && searchQuery === baseSearchQuery &&
          !isConversationalFollowUp({ ...ctx, strict_grounding: false }), () => { approximate = true; });
        if (!factQuestion || result.hits?.length || reference || effectiveMode === "vector") return result;
        const key = baseFieldLabel(baseSearchQuery);
        if (!key) return result;
        const retry = await deps.ipc.searchIndex({ ...params, mode: "lexical", query: key });
        return { ...retry, hits: retry.hits.filter(hit => isEvidenceLike(hit) && labelledFact(baseSearchQuery, [hit])) };
      },
    );
    hits = (Array.isArray(result.hits) ? result.hits : []).filter(
      (evidence): evidence is Evidence =>
        isEvidenceLike(evidence) &&
        evidence.source_type !== "web" &&
        scopes.includes(evidence.visibility) &&
        (!workspaceId || evidence.locator.workspace_id === workspaceId),
    );
  } catch (error) {
    warnings.push(`SEARCH_FAILED:${safeLabel(errorCode(error))}`);
  }

  hits = orderEvidence(reference ?? ctx.message, hits);
  const literalHit = reference && hits.some(hit => containsReference(hit, reference));
  if (!literalHit && wantsRerank && deps.rerank && hits.length > 1) {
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
      // A reranker may only reorder existing, visible evidence. Keep the original
      // text and locators and restore omitted candidates when a provider returns a subset.
      const byId = new Map(hits.map(hit => [hit.evidence_id, hit]));
      const ranked: Evidence[] = [];
      for (const scored of rerankRes.hits) {
        const original = byId.get(scored.evidence_id);
        if (!original || original.doc_id !== scored.doc_id || original.visibility !== scored.visibility) continue;
        ranked.push({ ...original, score: scored.score, score_breakdown: scored.score_breakdown });
        byId.delete(original.evidence_id);
      }
      hits = orderEvidence(ctx.message, [...ranked, ...byId.values()]);
      if (rerankRes.status.status === "degraded") {
        warnings.push("RERANK_DEGRADED");
      }
    } catch {
      warnings.push("RERANK_DEGRADED");
    }
  }
  hits = selectCoverage(reference ?? ctx.message, hits, effectiveTopK);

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
      const read = slice.evidence;
      // A re-index can take place between the search and slice calls. A range
      // selected against one version has no defined meaning in another.
      if (isEvidenceLike(read) && read.doc_id === primary.doc_id &&
          read.content_version !== primary.content_version) {
        warnings.push(`SLICE_UNAVAILABLE:${safeLabel(primary.doc_id)}`);
      }
      if (isEvidenceLike(read) && read.source_type !== "web" &&
          read.doc_id === primary.doc_id && read.visibility === primary.visibility &&
          read.locator?.workspace_id === primary.locator?.workspace_id &&
          read.content_version === primary.content_version &&
          (!workspaceId || read.locator.workspace_id === workspaceId) && scopes.includes(read.visibility) &&
          !ordered.some(hit => repeatsHit(read, hit))) {
        collected.set(read.evidence_id, read);
      }
    } catch {
      warnings.push(`SLICE_UNAVAILABLE:${safeLabel(primary.doc_id)}`);
    }
  }

  const promptEvidenceCap = Math.min(30, Math.max(MAX_PROMPT_EVIDENCE, effectiveTopK));
  let evidences = distinctEvidenceWindows([...collected.values()].slice(0, promptEvidenceCap));
  // The slice is a follow-up read and has no retrieval score of its own.
  const calibration = assessEvidenceCalibration(baseSearchQuery, ordered.slice(0, promptEvidenceCap));
  const { checkpointPrefix, history, attachmentsSuffix } = buildSessionHistoryEnvelopeParts(ctx);
  if (evidences.length === 0) {
    const hasAttachedContext = isOwner && attachmentsSuffix.length > 0;
    const strictLocalFile = isStrictLocalFileQuery(ctx.message);
    // A supplied excerpt can support reasoning, never a claim about the unseen original.
    if (isOwner && !strictGrounding && strictLocalFile && deps.llm && ctx.interaction_mode !== "work" &&
        asksAboutExcerpt(ctx.message)) {
      const reply = await generateConversationalAnswer(
        ctx, deps, decision, meter, start, warnings, "provided_text", scopes, EMPTY_OWNER_PROFILE_CONTEXT,
      );
      return { ...reply, calibration };
    }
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
    const reasonText = strictGrounding || strictLocalFile
      ? missingMaterialReply(ctx)
      : "我没找到相关资料，目前也没有可用的对话模型。";
    return {
      text: reasonText,
      calibration,
      evidence_ids: [],
      content_version: "none",
      warnings: uniqueStrings([...warnings, "NO_EVIDENCE_FOUND"]),
    };
  }
  // Only reject a single missing, structured field. Leave partial answers,
  // redactions, unusual number formats and attachments to the grounded reader.
  if (strictGrounding && !attachmentsSuffix.length && asksForContactValue(ctx.message)) {
    const field = [
      { name: "电话号码", wanted: /(?:电话(?:号码)?|手机号(?:码)?|phone number)/i,
        format: /\d(?:[\s().+*-]*\d){2,}|[零一二三四五六七八九〇幺]{3,}|\*{3,}/ },
      { name: "电子邮箱", wanted: /(?:邮箱|邮件地址|e-?mail address)/i,
        format: /@|＠|\bat\b|\*{3,}/i },
    ].find(f => f.wanted.test(ctx.message));
    if (field && !evidences.some(ev => field.format.test(
      [ev.context_before, ev.text, ev.context_after].join(" ")))) {
      return { text: "检索到的资料里没有可核对的" + field.name + "。", evidence_ids: [], content_version: "none",
        calibration, warnings: uniqueStrings([...warnings, "NO_EVIDENCE_FOUND"]) };
    }
  }
  if (!deps.llm) {
    return {
      ...extractiveOutcome(evidences, [...warnings, "LLM_GATEWAY_NOT_CONFIGURED"], "none", {
        visible_scopes: scopes, route: "LOCAL_RAG",
      }),
      calibration,
    };
  }

  const hasField = factQuestion && labelledFact(baseSearchQuery, evidences);
  // A high relevance score cannot prove a question is fully answered. Keep the
  // Work handoff for missing evidence even on apparently simple questions.
  const considerWork = !literalHit && canAutoEscalateToWork(ctx, deps);
  const readSmallFile = (docId: string) => traceStep(deps, {
    tool_name: "ipc.sliceDocument",
    label: "核对短文档全文",
    summary: docId,
    result_summary: value => value.truncated || value.next_cursor ? "只读到部分内容" : "已读取可用切片",
  }, () => deps.ipc.sliceDocument({ doc_id: docId, visible_scopes: scopes, start_line: 1, end_line: 180 }));
  const snapshot = considerWork && factQuestion && workspaceId
    ? await inspectSmallScope(deps.ipc, workspaceId, scopes, evidences,
        hasField || calibration.level === "strong" ? undefined : readSmallFile)
    : undefined;
  if (snapshot) evidences = snapshot.hits;
  const canEscalate = considerWork && !snapshot?.complete;
  const capabilityNotes = canEscalate && !factQuestion ? await loadCapabilityNotes(ctx, deps) : [];
  const [temporalEvidences, { block: annotationBlock, hasCorrection }] = await Promise.all([
    enrichEvidenceTimestamps(ctx, deps, evidences),
    renderEvidenceAnnotations(ctx, deps, evidences),
  ]);
  const temporalCue = buildTemporalVersionCue(temporalEvidences, hasCorrection);
  const calibrationCue = hasField ? "" : buildCalibrationGuidance(calibration, strictGrounding);
  const citations = promptCitations(temporalEvidences);
  const evidenceBlock = strictGrounding
    ? `证据列表：\n${formatEvidenceList(citations.records, ctx.message, promptEvidenceCap)}`
    : `以下是知识库自动召回的候选参考片段（可能包含无关噪声；仅采纳真正有助于回答当前问题的片段并用 [ev_xxx] 标注，无关或牵强的片段请直接静默忽略）：\n${formatEvidenceList(citations.records, ctx.message, promptEvidenceCap)}`;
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
      ...(hasField ? ["用户问的是当前资料里同名字段的值。先给出记录值和出处，保留原单位与限定。不推断聊天者身份。"] : conceptGuidance(ctx, deps)),
      `请求时间：${ctx.received_at}`,
      `当前位置：${redactText(locationLabel(ctx))}`,
      evidenceBlock,
      ...(approximate ? [APPROXIMATE_MATCH_NOTE] : []),
      ...(hasField && strictGrounding && citations.records.length === 1
        ? ["若该字段有值，原样复制唯一可用的出处标记 [" + citations.records[0]!.evidence_id + "]。"]
        : []),
      "先读现有片段。能回答就直接回答，只标注支持相应事实的编号。资料只有背景时，说明缺失，不附背景引用。明确废止版本不能证明现行规则。",
      ...(factQuestion ? ["如果所问事实查不到，只指出缺失的那一项，不列旁证或无关信息，不引用。若原文明确写了否定结论，则照常回答并引用。"] : []),
      ...(/(?:标明|给出|附上?|注明|标注).{0,5}行号/.test(ctx.message) ? ["按片段的起始行号和实际换行，给出包含答案的确切行号。"] : []),
      ...(snapshot?.complete ? ["当前范围已读完。缺少该字段时用一句话说明，不重复检索。"] : []),
      ...(snapshot && !snapshot.complete
        ? ["目录中仅有这一份文件，已查过可用切片，无法确认收录了完整原文。缺少依据时说明当前资料未提及，不重复列目录。"]
        : []),
      ...(canEscalate ? ["只在必须补读缺少的原文或有其他操作时切换 Work。不要为重复核对同一事实去查目录。"] : []),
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
    canEscalate ? WORK_ESCALATION_OPTIONS : ctx.interaction_mode !== "work" && decision.budget.model_tier === "fast"
      ? { local_qwen_output: "text" } : undefined,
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
  const parsed = parseModelAnswer(citations.restore(response.text));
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

  // Format-only answers may intentionally omit markers. Attribute only a unique
  // verbatim excerpt, never a rank, a paraphrase or a generic yes/no.
  if (!parsed.evidence_ids.length && factQuestion) {
    const quote = parsed.text.trim().replace(/^[“「『"']|[”」』"'。.!！]+$/gu, "").trim();
    if (quote.length >= 3 && !/^(?:不知道|不确定|没有|未找到|无法|不清楚)/.test(quote)) {
      const matches = evidences.filter(hit => hit.text.includes(quote));
      if (matches.length === 1) parsed.evidence_ids.push(matches[0]!.evidence_id);
    }
  }
  // The answer may cite an adjacent line. Review and display precisely the
  // redacted window and range supplied to the model, not just the anchor title.
  const displayed = evidences.map(hit => {
    if (!hit.context_before && !hit.context_after) return hit;
    const window = evidenceWindow(hit, ctx.message);
    return { ...hit, text: window.text, locator: {
      ...hit.locator,
      ...(window.hasBefore && hit.context_start_line ? { start_line: hit.context_start_line } : {}),
      ...(window.hasAfter && hit.context_end_line ? { end_line: hit.context_end_line } : {}),
    } };
  });
  const review = reviewAnswer({
    text: parsed.text,
    route: "LOCAL_RAG",
    claimed_evidence_ids: parsed.evidence_ids,
    collected_evidence: displayed,
    single_fact: factQuestion,
    visible_scopes: scopes,
  });
  return {
    text: factQuestion && /(?:只(?:要|答|回答|输出)(?:地点|名称|名字|数值|答案|结果|原文)|不加任何|不要标点|不要.*引用)/.test(ctx.message)
      ? review.text.replace(/\[ev_[A-Za-z0-9_-]+\]/g, "").trim()
      : review.text,
    calibration,
    evidence_ids: review.evidence_ids,
    ...(review.evidence_ids.length > 0
      ? { evidences: buildEvidenceSummaries(displayed, review.evidence_ids, scopes, "LOCAL_RAG") }
      : {}),
    ...(reasoning.length > 0 ? { reasoning } : {}),
    content_version: versionFor(review.evidence_ids, evidences, "none"),
    warnings: uniqueStrings([...warnings, ...review.warnings]),
  };
}
