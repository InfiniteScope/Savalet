import { planWork } from "./work-plan.ts";
export { planWork };
export { literalTargets } from "./routes/work-targets.ts";
export { rootTargets, type RootTarget } from "./routes/work-root-targets.ts";
export { exactScalarPatch, matchesFileLimit } from "./routes/file-limits.ts";
export { testEdit } from "./routes/work-progress.ts";
import { declinesLocalLookup, declinesWeb, publicSearchTopics, requestsLocalLookup, webOnlyClause, webAvailable, webCapabilityReply } from "./web-intent.ts";
import type {
  Answer,
  ExecutionTraceEvent,
  RequestContext,
  RouteDecision,
  RouteKind,
  TraceStep,
  ToolResult,
} from "@savalet/contracts";
import { evaluatePolicy, type PolicyAction } from "@savalet/policy-core";
import { decideTaskContext, declinesTaskProfile } from "@savalet/profile-user";
export { decideTaskContext, type TaskContextInput, type TaskContextDecision } from "@savalet/profile-user";
import { UsageMeter } from "@savalet/llm-gateway";
import { budgetForRoute, decideRouteByRules, hasReplyContext, isSmallTalkMessage, namedFileTask, planRoute } from "@savalet/router";
import { exactIntegerReply, isCasualShare, isTimeBoxedPlan, type DialogueMode } from "./dialogue.ts";
import { handleAgentLoop } from "./routes/agent-loop.ts";
import { handleDirectQuery } from "./routes/direct.ts";
import {
  detectUserProfileIntent,
  handleCorpusProfile,
  handleUserProfileDirectQuery,
} from "./routes/profile.ts";
import { localFactQuestion } from "./local-facts.ts";
import { canAutoEscalateToWork, handleLocalRag, isConversationalFollowUp, isStrictLocalFileQuery } from "./routes/rag.ts";
import { handleWebSearch } from "./routes/web.ts";
import {
  applyHarnessBudget,
  deniedAnswer,
  enableTraceStreaming,
  sanitizeReasoning,
  traceStep,
  uniqueStrings,
} from "./shared.ts";
import type { OrchestratorDeps, RouteHandler, RouteOutcome } from "./types.ts";

export type {
  CorpusProfileProvider,
  CorpusProfileService,
  CorpusProfileSource,
  HarnessRuntimeConfig,
  OrchestratorDeps,
  RouteOutcome,
  UserProfileService,
  WebEvidenceBatch,
  WebSearchProvider,
  WebSearchSource,
  WebToolsService,
} from "./types.ts";

export { reviewAnswer, parseModelAnswer, extractEvidenceIds } from "./review.ts";
export {
  buildHarnessInstructionRules,
  buildSystemRules,
  JSON_INSTRUCTION,
  MARKDOWN_ANSWER_INSTRUCTION,
  SYSTEM_RULES,
} from "./shared.ts";
export type { SystemRuleOptions } from "./shared.ts";
export type {
  ParsedModelAnswer,
  ParseModelAnswerOptions,
  ReviewAnswerInput,
  ReviewAnswerResult,
} from "./review.ts";
export { buildSearchQuery, isConversationalFollowUp, isStrictLocalFileQuery } from "./routes/rag.ts";
export { declinesFileChanges, namedFileTask } from "@savalet/router";
export { detectUserProfileIntent, handleUserProfileDirectQuery } from "./routes/profile.ts";
export {
  expandOwnerQueryWithAliases,
  invalidateSessionProfileCache,
  isExplicitRememberMessage,
  loadOwnerProfileContext,
  resolveUserProfileScopeFilter,
  resolveWorkspaceScope,
  saveExplicitUserPreference,
  type LoadedOwnerProfileContext,
} from "./profile-context.ts";
import { isExplicitRememberMessage, isOwnerPersonalStatement, profileContext } from "./profile-context.ts";

const ENTRY_ACTIONS: Record<RouteKind, PolicyAction> = {
  DIRECT_QUERY: "catalog.read",
  LOCAL_RAG: "knowledge.search",
  CORPUS_PROFILE: "profile.corpus.read",
  WEB_SEARCH: "web.fetch",
  AGENT_LOOP: "knowledge.search",
};

const ROUTE_HANDLERS: Record<Exclude<RouteKind, "LOCAL_RAG">, RouteHandler> = {
  DIRECT_QUERY: (ctx, deps) => handleDirectQuery(ctx, deps),
  CORPUS_PROFILE: (ctx, deps, decision, meter) =>
    handleCorpusProfile(ctx, deps, decision, meter),
  WEB_SEARCH: (ctx, deps, decision, meter) => handleWebSearch(ctx, deps, decision, meter),
  AGENT_LOOP: (ctx, deps, decision, meter, start) =>
    handleAgentLoop(ctx, deps, decision, meter, start),
};

async function dispatchRoute(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  decision: RouteDecision,
  meter: UsageMeter,
  start: number,
  dialogue?: DialogueMode,
) {
  if (decision.route === "LOCAL_RAG") {
    return handleLocalRag(ctx, deps, decision, meter, start, dialogue);
  }
  if (decision.route === "DIRECT_QUERY" && detectUserProfileIntent(ctx.message)) {
    return handleUserProfileDirectQuery(ctx, deps);
  }
  return ROUTE_HANDLERS[decision.route](ctx, deps, decision, meter, start);
}

// A user-selected tool is a closed turn. Its output must never enter a
// planner, become a write request or be rendered as a live Markdown link.
async function runPluginCommand(ctx: RequestContext, deps: OrchestratorDeps): Promise<RouteOutcome> {
  const tool_name = "plugin.run";
  const call_id = "requested_plugin";
  const result = await traceStep<ToolResult>(deps, {
    tool_name, call_id, summary: "本轮指定的工具",
    status: value => value.status,
    result_summary: value => value.status === "success" ? "已返回文本" : "工具未能完成",
  }, () => deps.tools!.invoke(ctx, { tool_name, call_id, arguments: {} }));
  const { text, reason_code } = result.content;
  if (result.status !== "success" || typeof text !== "string") {
    return { text: "本地插件未返回结果。请在「我的插件」中检查授权并重新试用。", evidence_ids: [],
      content_version: "none", warnings: [typeof reason_code === "string" ? reason_code : "COMPAT_FAILED"] };
  }
  const fence = "~".repeat(1 + Math.max(2, ...(text.match(/~+/g) ?? []).map(run => run.length)));
  return { text: fence + "text\n" + text + "\n" + fence + (result.truncated ? "\n\n仅显示部分结果。" : ""),
    evidence_ids: [], content_version: "none", warnings: [] };
}

/**
 * 一次请求的完整控制面管线：
 * 上下文 → 安全准入/限流 → 路由 → 受控检索/工具/模型 → 回答终审。
 */
export async function handleRequest(
  ctx: RequestContext,
  deps: OrchestratorDeps,
): Promise<Answer> {
  const start = typeof deps.now === "function" ? deps.now() : Date.now();
  const ruleRoute = decideRouteByRules(ctx);
  const interactionMode = ctx.viewer?.role === "owner" ? ctx.interaction_mode ?? "chat" : "chat";

  // 轨迹在编排层统一收集：即使非流式请求也保留工具时间线；只有入口显式注入
  // `onTrace` 时才开启上游流式，避免普通请求被不必要地切成 SSE。
  const externalOnTrace = deps.onTrace;
  const traceSteps: TraceStep[] = [];
  // 主人级 Harness 个性化配置仅对已鉴权主人生效；公开访客强制剥离，防止任何个人指令或预算偏置泄漏。
  const ownerHarness = ctx.viewer?.role === "owner" ? deps.harnessConfig : undefined;
  const traceDeps: OrchestratorDeps = {
    ...deps,
    ...(ownerHarness ? { harnessConfig: ownerHarness } : { harnessConfig: undefined }),
    onTrace: (event: ExecutionTraceEvent) => {
      if (event.type === "tool_start") {
        traceSteps.push({
          call_id: event.call_id,
          tool_name: event.tool_name,
          label: event.label,
          summary: event.summary,
          status: "running",
        });
      } else if (event.type === "tool_end") {
        const step = traceSteps.find((item) => item.call_id === event.call_id);
        if (step) {
          step.status = event.status;
          step.duration_ms = event.duration_ms;
          step.result_summary = event.result_summary;
          if (typeof event.preview === "string" && event.preview.length > 0) {
            step.preview = event.preview;
          }
        } else {
          traceSteps.push({
            call_id: event.call_id,
            tool_name: event.tool_name,
            label: event.label,
            summary: "",
            status: event.status,
            duration_ms: event.duration_ms,
            result_summary: event.result_summary,
            ...(typeof event.preview === "string" && event.preview.length > 0
              ? { preview: event.preview }
              : {}),
          });
        }
      }
      try {
        externalOnTrace?.(event);
      } catch {
        // 外部 SSE 消费者异常不得中断工具执行或问答主流程。
      }
    },
  };
  if (externalOnTrace) enableTraceStreaming(traceDeps);

  // 准入检查先于任何模型调用，防止畸形身份或空作用域请求消耗模型预算。
  const admission = evaluatePolicy(ctx, "knowledge.search");
  deps.audit?.record(ctx, "request.admit", {}, admission);
  if (!admission.allowed) {
    return {
      ...deniedAnswer(admission.reason_code, ruleRoute.route, new UsageMeter(), start, deps),
      interaction_mode: interactionMode,
    };
  }

  if (deps.rateLimiter) {
    const key =
      deps.rateLimitKey?.(ctx) ??
      (typeof ctx.viewer?.user_id === "string" && ctx.viewer.user_id.length > 0
        ? ctx.viewer.user_id
        : ctx.viewer?.role ?? "anonymous");
    const status = deps.rateLimiter.check(key, start);
    if (!status.allowed) {
      return {
        ...deniedAnswer("RATE_LIMITED", ruleRoute.route, new UsageMeter(), start, deps),
        interaction_mode: interactionMode,
      };
    }
  }

  const meter = new UsageMeter();
  const capability = webCapabilityReply(ctx, deps);
  const arithmetic = exactIntegerReply(ctx);
  const delegation = deps.agentDelegation && interactionMode === "work" && !ctx.strict_grounding &&
    ctx.viewer.role === "owner" && deps.tools?.has("agent.delegate");
  const directText = delegation || deps.requestedSkill || deps.requestedPlugin ? undefined : capability ?? arithmetic;
  const fileTask = ctx.viewer.role === "owner" ? namedFileTask(ctx.message) : undefined;
  const attached = ctx.viewer.role === "owner" && (!!ctx.session_window?.attachments_context?.trim() ||
    !!deps.images?.length || /^(?:以下内容为本轮用户主动上传的临时附加文件|--- 临时附件 #)/m.test(ctx.session_window?.summary ?? ""));
  const followUp = isConversationalFollowUp(ctx);
  const context = decideTaskContext({
    query: ctx.message, owner: ctx.viewer.role === "owner", strict: !!ctx.strict_grounding,
    selectedSource: attached, project: !!(ctx.location?.workspace_id || deps.selectedProfileScope),
    followUp, casual: isSmallTalkMessage(ctx.message) || isCasualShare(ctx),
  });
  traceDeps.skipTaskProfile = context.profile === "skip" || !!deps.skipTaskProfile;
  const directConversation = interactionMode === "chat" && ruleRoute.route === "LOCAL_RAG" &&
    (context.knowledgeReason === "supplied" || context.knowledgeReason === "self_contained" &&
      !fileTask && !isStrictLocalFileQuery(ctx.message) && !isSmallTalkMessage(ctx.message));
  let decision: RouteDecision;
  let dialogue: DialogueMode | undefined;
  try {
    if (deps.requestedPlugin) {
      if (interactionMode !== "work" || ctx.viewer.role !== "owner" || ctx.strict_grounding || deps.agentDelegation ||
          deps.requestedSkill || !deps.tools?.has("plugin.run")) {
        return { ...deniedAnswer("ACTION_FORBIDDEN", "DIRECT_QUERY", meter, start, deps),
          warnings: ["PLUGIN_UNAVAILABLE"], interaction_mode: interactionMode };
      }
      decision = { route: "DIRECT_QUERY", planner: "rule", reason: "仅执行用户指定的本地插件工具",
        needs_web: false, budget: budgetForRoute("DIRECT_QUERY") };
    } else if (delegation) {
      decision = { route: "AGENT_LOOP", planner: "rule", reason: "本轮可提议向外部 Agent 发送纯文本",
        needs_web: false, budget: budgetForRoute("AGENT_LOOP") };
    } else if (deps.requestedSkill) {
      if (interactionMode !== "work" || ctx.viewer.role !== "owner" || ctx.strict_grounding ||
          !deps.tools?.has("skill.read") || declinesLocalLookup(ctx.message) || webOnlyClause(ctx)) {
        return { ...deniedAnswer("ACTION_FORBIDDEN", "AGENT_LOOP", meter, start, deps),
          text: "当前权限或检索范围不允许读取指定资源。请检查 Work 模式、插件授权和本轮要求。",
          warnings: ["SKILL_UNAVAILABLE"], interaction_mode: interactionMode };
      }
      decision = { route: "AGENT_LOOP", planner: "rule", reason: "按用户指定先读取已授权的技能或提示词",
        needs_web: false, budget: budgetForRoute("AGENT_LOOP") };
    } else if (directText !== undefined) {
      decision = { route: "DIRECT_QUERY", planner: "rule", reason: arithmetic !== undefined ? "直接计算整数结果" : "查询当前会话联网权限",
        needs_web: false, budget: budgetForRoute("DIRECT_QUERY") };
    } else if (webOnlyClause(ctx)) {
      decision = { route: "WEB_SEARCH", planner: "rule", reason: "仅检索明确指定的公开主题",
        needs_web: true, budget: budgetForRoute("WEB_SEARCH") };
    } else if (context.knowledgeReason === "declined") {
      dialogue = attached ? "attached" : "no_lookup";
      decision = { route: "LOCAL_RAG", planner: "rule", reason: "本轮按要求仅使用对话或附件",
        needs_web: false, budget: budgetForRoute("LOCAL_RAG") };
    } else if (interactionMode === "chat" && attached && context.knowledge === "selected" &&
        (ruleRoute.route === "LOCAL_RAG" || ruleRoute.route === "CORPUS_PROFILE")) {
      dialogue = "attached";
      decision = { route: "LOCAL_RAG", planner: "rule", reason: "直接阅读本轮已提供的材料",
        needs_web: false, budget: budgetForRoute("LOCAL_RAG") };
    } else if (interactionMode === "work" && ctx.viewer.role === "owner" && ctx.location?.workspace_id &&
               !ctx.strict_grounding && planWork(ctx.message).change && deps.tools?.has("workspace.read_file")) {
      decision = { route:"AGENT_LOOP", planner:"rule", reason:"按本轮要求核对并交付工作区文件",
        needs_web:false, budget:budgetForRoute("AGENT_LOOP") };
    } else if (interactionMode === "chat" && deps.fileFollowUp &&
               deps.fileFollowUp.workspace_id === ctx.location?.workspace_id && canAutoEscalateToWork(ctx, deps) &&
               deps.tools?.has(deps.fileFollowUp.kind === "continue" ? "local_notes.write" : "workspace.read_file")) {
      decision = { route: "AGENT_LOOP", planner: "rule",
        reason: deps.fileFollowUp.kind === "continue" ? "继续已确认的分步创建任务" : "核对上次操作涉及的文件",
        needs_web: false, budget: budgetForRoute("AGENT_LOOP") };
    } else if (interactionMode === "chat" && fileTask === "read" && ctx.location?.workspace_id &&
               !ctx.session_window?.attachments_context && canAutoEscalateToWork(ctx, deps) &&
               deps.tools?.has("workspace.read_file")) {
      decision = { route: "AGENT_LOOP", planner: "rule", reason: "按指定文件名读取当前工作区原文",
        needs_web: false, budget: budgetForRoute("AGENT_LOOP") };
    } else if (ctx.viewer.role === "owner" && ctx.location?.workspace_id && !ctx.strict_grounding &&
               !ctx.session_window?.attachments_context && planWork(ctx.message).investigate &&
               (interactionMode === "work" || canAutoEscalateToWork(ctx, deps)) && deps.tools?.has("workspace.read_file")) {
      decision = { route: "AGENT_LOOP", planner: "rule", reason: "在当前工作区核对实现与测试",
        needs_web: false, budget: budgetForRoute("AGENT_LOOP") };
    } else if (declinesWeb(ctx.message) && !(interactionMode === "work" && (requestsLocalLookup(ctx.message) || fileTask)) &&
               fileTask !== "edit") {
      if (directConversation) dialogue = "self_contained";
      else if (!ctx.strict_grounding && hasReplyContext(ctx) && !isStrictLocalFileQuery(ctx.message) &&
          !requestsLocalLookup(ctx.message)) dialogue = "follow_up";
      decision = { route: "LOCAL_RAG", planner: "rule", reason: "本轮不使用联网检索",
        needs_web: false, budget: budgetForRoute("LOCAL_RAG") };
    } else if (publicSearchTopics(ctx) && webAvailable(ctx, deps)) {
      decision = { route: "WEB_SEARCH", planner: "rule", reason: "用公开主题核实近期进展或更新过时的推荐",
        needs_web: true, budget: budgetForRoute("WEB_SEARCH") };
    } else if (isOwnerPersonalStatement(ctx)) {
      decision = {
        route: "LOCAL_RAG", planner: "rule", reason: "主人分享个人偏好，跳过分类与检索",
        needs_web: false, budget: budgetForRoute("LOCAL_RAG"),
      };
    } else if (interactionMode === "work") {
      decision = (ruleRoute.route === "WEB_SEARCH" && !declinesWeb(ctx.message)) ||
          isSmallTalkMessage(ctx.message) || detectUserProfileIntent(ctx.message)
        ? ruleRoute
        : {
            route: "AGENT_LOOP",
            reason: "Work 模式启用受控工具循环",
            planner: "rule",
            needs_web: false,
            budget: budgetForRoute("AGENT_LOOP"),
          };
    } else if (ruleRoute.route === "LOCAL_RAG" && isCasualShare(ctx) && !fileTask && !requestsLocalLookup(ctx.message)) {
      dialogue = "small_talk";
      decision = { ...ruleRoute, reason: "日常分享或倾诉，仅使用当前对话" };
    } else if (ruleRoute.route === "LOCAL_RAG" && isTimeBoxedPlan(ctx) && !requestsLocalLookup(ctx.message)) {
      dialogue = "planning";
      decision = { ...ruleRoute, planner: "rule", reason: "根据本轮给定的目标和时长规划" };
    } else if (directConversation) {
      dialogue = "self_contained";
      decision = { ...ruleRoute, reason: "当前问题可直接回答，跳过资料检索" };
    } else if (ruleRoute.route === "LOCAL_RAG" && localFactQuestion(ctx)) {
      decision = ruleRoute;
    } else if (ownerHarness?.enable_model_router_fallback === false || followUp) {
      decision = ruleRoute;
    } else {
      const plan = await planRoute(ctx, { fastGateway: deps.llm, signal: deps.signal });
      decision = plan.decision;
      dialogue = plan.dialogue;
      if (plan.classifier_usage) meter.record(plan.classifier_usage);
    }
  } catch {
    decision = ruleRoute;
  }

  if (dialogue === "follow_up" && context.profileReason !== "requested") traceDeps.skipTaskProfile = true;
  // 应用主人级编排预算覆盖（仅放宽或收紧安全上限内的步数/输出/超时，绝不突破零模型直出规则）。
  decision = applyHarnessBudget(decision, ownerHarness, ctx);

  traceDeps.onTrace?.({
    type: "route",
    route: decision.route,
    reason: decision.reason,
    model_tier: decision.budget.model_tier,
  });

  const isUserProfileQuery =
    !deps.requestedPlugin && decision.route === "DIRECT_QUERY" && detectUserProfileIntent(ctx.message);
  const entryAction = isUserProfileQuery ? "profile.user.read" : ENTRY_ACTIONS[decision.route];
  const entryDecision = evaluatePolicy(ctx, entryAction, {});
  deps.audit?.record(ctx, entryAction, {}, entryDecision);
  if (!entryDecision.allowed) {
    return {
      ...deniedAnswer(entryDecision.reason_code, decision.route, meter, start, deps),
      interaction_mode: interactionMode,
    };
  }

  try {
    const outcome: RouteOutcome = deps.signal?.aborted
      ? { text: "本次请求已取消。", evidence_ids: [], content_version: "none", warnings: ["ABORTED"] }
      : deps.requestedPlugin ? await runPluginCommand(ctx, traceDeps)
      : directText !== undefined
        ? { text: directText, evidence_ids: [], content_version: "none", warnings: [] }
        : await dispatchRoute(ctx, traceDeps, decision, meter, start, dialogue);

    // 仅在主人非直出且非显式记忆对话后，基于主人原始输入提炼隐式偏好草稿（绝不传入网页/文章原文）。
    if (
      !deps.signal?.aborted &&
      ctx.viewer.role === "owner" &&
      ownerHarness?.auto_extract_profile_drafts !== false &&
      !deps.requestedPlugin && decision.route !== "DIRECT_QUERY" &&
      !traceSteps.some(step => step.tool_name === "dsh.search") &&
      !declinesTaskProfile(ctx.message) &&
      !isExplicitRememberMessage(ctx.message) &&
      deps.userProfile?.extractImplicitDrafts
    ) {
      try {
        const extractedDrafts = await deps.userProfile.extractImplicitDrafts(profileContext(ctx, deps), ctx.message);
        if (Array.isArray(extractedDrafts) && extractedDrafts.length > 0) {
          try {
            deps.onProfileHints?.(extractedDrafts);
          } catch {
            // 外部提示回调异常不得影响主问答交付。
          }
        }
      } catch {
        // 隐式提炼失败不得阻塞主问答交付。
      }
    }

    const reasoning = sanitizeReasoning(outcome.reasoning);
    return {
      text: outcome.text,
      route: outcome.escalated_to_work ? "AGENT_LOOP" : decision.route,
      interaction_mode: interactionMode,
      ...(outcome.escalated_to_work
        ? { escalated_to_work: true, escalation_reason: outcome.escalation_reason }
        : {}),
      evidence_ids: outcome.evidence_ids,
      ...(outcome.calibration ? { calibration: outcome.calibration } : {}),
      ...(outcome.evidences && outcome.evidences.length > 0
        ? { evidences: outcome.evidences }
        : {}),
      ...(reasoning.length > 0 ? { reasoning } : {}),
      ...(traceSteps.length > 0 ? { trace: traceSteps } : {}),
      content_version: outcome.content_version,
      warnings: uniqueStrings(outcome.warnings),
      usage: meter.total(
        Math.max(0, (typeof deps.now === "function" ? deps.now() : Date.now()) - start),
        outcome.escalated_to_work ? "main" : decision.budget.model_tier,
      ),
    };
  } catch {
    return {
      text: "处理请求时发生内部错误，请稍后重试。",
      route: decision.route,
      interaction_mode: interactionMode,
      evidence_ids: [],
      ...(traceSteps.length > 0 ? { trace: traceSteps } : {}),
      content_version: "none",
      warnings: ["ORCHESTRATOR_ERROR"],
      usage: meter.total(
        Math.max(0, (typeof deps.now === "function" ? deps.now() : Date.now()) - start),
        decision.budget.model_tier,
      ),
    };
  }
}
