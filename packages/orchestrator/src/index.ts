import type {
  Answer,
  ExecutionTraceEvent,
  RequestContext,
  RouteDecision,
  RouteKind,
  TraceStep,
} from "@savalet/contracts";
import { evaluatePolicy, type PolicyAction } from "@savalet/policy-core";
import { UsageMeter } from "@savalet/llm-gateway";
import { decideRouteByRules, planRoute } from "@savalet/router";
import { handleAgentLoop } from "./routes/agent-loop.ts";
import { handleDirectQuery } from "./routes/direct.ts";
import {
  detectUserProfileIntent,
  handleCorpusProfile,
  handleUserProfileDirectQuery,
} from "./routes/profile.ts";
import { handleLocalRag, isConversationalFollowUp } from "./routes/rag.ts";
import { handleWebSearch } from "./routes/web.ts";
import { deniedAnswer, enableTraceStreaming, sanitizeReasoning, uniqueStrings } from "./shared.ts";
import type { OrchestratorDeps, RouteHandler } from "./types.ts";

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
import { isExplicitRememberMessage } from "./profile-context.ts";

const ENTRY_ACTIONS: Record<RouteKind, PolicyAction> = {
  DIRECT_QUERY: "catalog.read",
  LOCAL_RAG: "knowledge.search",
  CORPUS_PROFILE: "profile.corpus.read",
  WEB_SEARCH: "web.fetch",
  AGENT_LOOP: "knowledge.search",
};

const ROUTE_HANDLERS: Record<RouteKind, RouteHandler> = {
  DIRECT_QUERY: (ctx, deps) => handleDirectQuery(ctx, deps),
  LOCAL_RAG: (ctx, deps, decision, meter) => handleLocalRag(ctx, deps, decision, meter),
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
) {
  if (decision.route === "DIRECT_QUERY" && detectUserProfileIntent(ctx.message)) {
    return handleUserProfileDirectQuery(ctx, deps);
  }
  return ROUTE_HANDLERS[decision.route](ctx, deps, decision, meter, start);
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
  const ruleRoute = decideRouteByRules(ctx).route;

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
    return deniedAnswer(admission.reason_code, ruleRoute, new UsageMeter(), start, deps);
  }

  if (deps.rateLimiter) {
    const key =
      deps.rateLimitKey?.(ctx) ??
      (typeof ctx.viewer?.user_id === "string" && ctx.viewer.user_id.length > 0
        ? ctx.viewer.user_id
        : ctx.viewer?.role ?? "anonymous");
    const status = deps.rateLimiter.check(key, start);
    if (!status.allowed) {
      return deniedAnswer("RATE_LIMITED", ruleRoute, new UsageMeter(), start, deps);
    }
  }

  const meter = new UsageMeter();
  let decision: RouteDecision;
  try {
    if (ownerHarness?.enable_model_router_fallback === false || isConversationalFollowUp(ctx)) {
      decision = decideRouteByRules(ctx);
    } else {
      const plan = await planRoute(ctx, { fastGateway: deps.llm });
      decision = plan.decision;
      if (plan.classifier_usage) meter.record(plan.classifier_usage);
    }
  } catch {
    decision = decideRouteByRules(ctx);
  }

  // 应用主人级编排预算覆盖（仅放宽或收紧安全上限内的步数/输出/超时，绝不突破零模型直出规则）。
  if (ownerHarness && decision.budget.model_tier !== "none") {
    const nextBudget = { ...decision.budget };
    if (
      decision.route === "AGENT_LOOP" &&
      typeof ownerHarness.max_agent_steps === "number" &&
      Number.isFinite(ownerHarness.max_agent_steps)
    ) {
      nextBudget.max_steps = Math.max(2, Math.min(12, Math.round(ownerHarness.max_agent_steps)));
    }
    if (
      typeof ownerHarness.max_output_tokens === "number" &&
      Number.isFinite(ownerHarness.max_output_tokens) &&
      ownerHarness.max_output_tokens >= 1024
    ) {
      nextBudget.max_output_tokens = Math.min(16384, Math.round(ownerHarness.max_output_tokens));
    }
    if (
      typeof ownerHarness.step_timeout_sec === "number" &&
      Number.isFinite(ownerHarness.step_timeout_sec) &&
      ownerHarness.step_timeout_sec >= 15
    ) {
      nextBudget.timeout_ms = Math.max(
        15_000,
        Math.min(180_000, Math.round(ownerHarness.step_timeout_sec) * 1000),
      );
    }
    decision = { ...decision, budget: nextBudget };
  }

  traceDeps.onTrace?.({
    type: "route",
    route: decision.route,
    reason: decision.reason,
    model_tier: decision.budget.model_tier,
  });

  const isUserProfileQuery =
    decision.route === "DIRECT_QUERY" && detectUserProfileIntent(ctx.message);
  const entryAction = isUserProfileQuery ? "profile.user.read" : ENTRY_ACTIONS[decision.route];
  const entryDecision = evaluatePolicy(ctx, entryAction, {});
  deps.audit?.record(ctx, entryAction, {}, entryDecision);
  if (!entryDecision.allowed) {
    return deniedAnswer(entryDecision.reason_code, decision.route, meter, start, deps);
  }

  try {
    const outcome = await dispatchRoute(ctx, traceDeps, decision, meter, start);

    // 仅在主人非直出且非显式记忆对话后，基于主人原始输入提炼隐式偏好草稿（绝不传入网页/文章原文）。
    if (
      ctx.viewer.role === "owner" &&
      ownerHarness?.auto_extract_profile_drafts !== false &&
      decision.route !== "DIRECT_QUERY" &&
      !isExplicitRememberMessage(ctx.message) &&
      deps.userProfile?.extractImplicitDrafts
    ) {
      try {
        const extractedDrafts = await deps.userProfile.extractImplicitDrafts(ctx, ctx.message);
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
      route: decision.route,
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
        decision.budget.model_tier,
      ),
    };
  } catch {
    return {
      text: "处理请求时发生内部错误，请稍后重试。",
      route: decision.route,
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
