import type { Evidence, RequestContext, RouteDecision, ToolResult } from "@savalet/contracts";
import { effectiveVisibleScopes, redactText } from "@savalet/policy-core";
import {
  LlmGatewayError,
  type GatewayResponse,
  type PromptEnvelope,
  type UsageMeter,
} from "@savalet/llm-gateway";
import { ToolRuntime, createCoreToolAdapters } from "@savalet/tool-runtime";
import { loadUserProfilePrefix } from "../profile-context.ts";
import { parseModelAnswer, reviewAnswer } from "../review.ts";
import {
  JSON_INSTRUCTION,
  MAX_AGENT_OBSERVATIONS,
  MAX_AGENT_OBSERVATION_CHARS,
  MAX_PROMPT_EVIDENCE,
  SYSTEM_RULES,
  errorCode,
  evidenceSummary,
  isEvidenceLike,
  isRecord,
  locationLabel,
  nowMs,
  safeLabel,
  truncate,
  uniqueStrings,
  versionFor,
  withTimeout,
} from "../shared.ts";
import type { OrchestratorDeps, RouteOutcome } from "../types.ts";

function collectToolEvidence(
  result: ToolResult,
  visibleScopes: readonly string[],
  collected: Map<string, Evidence>,
): void {
  if (!isRecord(result?.content)) return;
  const candidates: unknown[] = [];
  if (Array.isArray(result.content.evidences)) candidates.push(...result.content.evidences);
  if (Array.isArray(result.content.hits)) candidates.push(...result.content.hits);
  if (result.content.evidence !== undefined) candidates.push(result.content.evidence);
  for (const candidate of candidates) {
    if (
      isEvidenceLike(candidate) &&
      candidate.source_type !== "web" &&
      visibleScopes.includes(candidate.visibility)
    ) {
      collected.set(candidate.evidence_id, candidate);
    }
  }
}

function formatToolObservation(call: { tool_name: string }, result: ToolResult): string {
  const payload = {
    tool_name: call.tool_name,
    status: result.status,
    content: result.content,
    evidence_ids: result.evidence_ids,
    truncated: result.truncated,
    ...(result.next_cursor ? { next_cursor: result.next_cursor } : {}),
  };
  let serialized = "";
  try {
    serialized = JSON.stringify(payload);
  } catch {
    serialized = `{"tool_name":"${call.tool_name}","status":"${result.status}"}`;
  }
  return `工具 ${call.tool_name} 返回：${redactText(truncate(serialized, MAX_AGENT_OBSERVATION_CHARS))}`;
}

function resolveToolRuntime(deps: OrchestratorDeps): ToolRuntime {
  if (deps.tools) return deps.tools;
  const runtime = new ToolRuntime({
    audit: deps.audit,
    max_content_chars: 2400,
    max_items: 20,
  });
  for (const tool of createCoreToolAdapters(deps.ipc, { evidence_text_chars: 1600 })) {
    runtime.register(tool);
  }
  return runtime;
}

export async function handleAgentLoop(
  ctx: RequestContext,
  deps: OrchestratorDeps,
  decision: RouteDecision,
  meter: UsageMeter,
  start: number,
): Promise<RouteOutcome> {
  const scopes = effectiveVisibleScopes(ctx);
  const warnings: string[] = [];
  const collected = new Map<string, Evidence>();
  const deniedCounts = new Map<string, number>();
  const budget = decision.budget;

  if (budget.model_tier === "none" || budget.max_steps <= 0) {
    return {
      text: "当前预算不允许执行多步循环。",
      evidence_ids: [],
      content_version: "none",
      warnings: ["BUDGET_EXHAUSTED"],
    };
  }
  if (!deps.llm) {
    return {
      text: "未配置模型网关，无法执行多步循环。",
      evidence_ids: [],
      content_version: "none",
      warnings: ["LLM_GATEWAY_NOT_CONFIGURED"],
    };
  }

  const profilePrefix = await loadUserProfilePrefix(ctx, deps, warnings);
  const runtime = resolveToolRuntime(deps);
  const toolSpecs = runtime.listTools().map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
  const observations: string[] = [];
  const deadline = start + budget.timeout_ms;
  let finalText = "";
  let completed = false;
  let pendingApproval: string | undefined;
  let stoppedEarly = false;

  for (let step = 0; step < budget.max_steps; step += 1) {
    const current = nowMs(deps);
    if (current >= deadline) {
      warnings.push("BUDGET_EXHAUSTED", "TIMEOUT");
      stoppedEarly = true;
      break;
    }
    const remainingTimeout = Math.max(1, deadline - current);
    const stepBudget = { ...budget, timeout_ms: remainingTimeout };
    const envelope: PromptEnvelope = {
      stable_prefix: [
        ...SYSTEM_RULES,
        ...profilePrefix,
        "你正在受控工具循环中工作。需要工具时调用已提供的工具，不得虚构工具名。若工具返回 denied 或 pending_approval，不得声称操作成功。",
        JSON_INSTRUCTION,
      ],
      dynamic_suffix: [
        `用户问题：${ctx.message}`,
        `当前位置：${redactText(locationLabel(ctx))}`,
        ...(ctx.session_window?.summary
          ? [`会话摘要：${truncate(ctx.session_window.summary, 1000)}`]
          : []),
        observations.length > 0
          ? `已有工具观察：\n${observations.join("\n\n")}`
          : "尚未调用工具。",
      ],
    };

    let response: GatewayResponse | null = null;
    try {
      response = await withTimeout(
        deps.llm.generate(envelope, stepBudget, {
          tools: toolSpecs,
        }),
        remainingTimeout,
        "AGENT_LOOP 单步模型调用超时",
      );
      meter.record(response.usage);
    } catch (error) {
      const code = error instanceof LlmGatewayError ? error.code : errorCode(error);
      warnings.push(`LLM_ERROR:${safeLabel(code)}`);
      if (
        code === "TIMEOUT" ||
        code === "INPUT_BUDGET_EXCEEDED" ||
        code === "OUTPUT_BUDGET_EXCEEDED"
      ) {
        warnings.push("BUDGET_EXHAUSTED");
      }
      stoppedEarly = true;
      break;
    }
    if (!response) {
      stoppedEarly = true;
      break;
    }

    const responseText = typeof response.text === "string" ? response.text.trim() : "";
    const toolCalls = Array.isArray(response.tool_calls) ? response.tool_calls : [];
    if (toolCalls.length === 0) {
      finalText = responseText;
      completed = true;
      break;
    }

    if (responseText.length > 0) {
      observations.push(`模型说明：${truncate(responseText, 600)}`);
    }

    let stopAfterTools = false;
    for (const call of toolCalls) {
      const result = await runtime.invoke(ctx, call);
      collectToolEvidence(result, scopes, collected);
      observations.push(formatToolObservation(call, result));
      while (observations.length > MAX_AGENT_OBSERVATIONS) {
        observations.shift();
      }

      if (result.status === "pending_approval") {
        pendingApproval =
          typeof result.content.approval_prompt === "string" &&
          result.content.approval_prompt.length > 0
            ? result.content.approval_prompt
            : "该操作需要人工确认后才能继续。";
        warnings.push("APPROVAL_REQUIRED");
        stopAfterTools = true;
        break;
      }
      if (result.status === "denied") {
        warnings.push(`TOOL_DENIED:${safeLabel(call.tool_name)}`);
        deniedCounts.set(call.tool_name, (deniedCounts.get(call.tool_name) ?? 0) + 1);
      } else if (result.status === "failed") {
        warnings.push(`TOOL_FAILED:${safeLabel(call.tool_name)}`);
      } else if (result.status === "cancelled") {
        warnings.push(`TOOL_CANCELLED:${safeLabel(call.tool_name)}`);
      }
    }

    if (stopAfterTools) break;
    if ([...deniedCounts.values()].some((count) => count >= 2)) {
      warnings.push("TOOL_DENIED_REPEATED");
      stoppedEarly = true;
      break;
    }
  }

  if (!completed && !pendingApproval && !stoppedEarly) {
    warnings.push("BUDGET_EXHAUSTED");
  }

  const evidences = [...collected.values()].slice(0, MAX_PROMPT_EVIDENCE);
  let text: string;
  let claimedEvidenceIds: string[] = [];

  if (pendingApproval) {
    text = `操作需要人工确认后才能继续：${pendingApproval}`;
  } else if (completed && finalText.length > 0) {
    const parsed = parseModelAnswer(
      finalText,
      evidences.map((evidence) => evidence.evidence_id),
    );
    text = parsed.text;
    claimedEvidenceIds = parsed.evidence_ids;
  } else {
    if (completed) warnings.push("EMPTY_MODEL_RESPONSE");
    text = `已达到本次执行预算上限，以下是已收集到的结果：\n${evidenceSummary(evidences)}`;
    claimedEvidenceIds = evidences.slice(0, 5).map((evidence) => evidence.evidence_id);
  }

  if (deniedCounts.size > 0) {
    text = `注意：部分工具调用被安全策略拒绝，相关操作未执行。\n\n${text}`;
  }
  if (pendingApproval) {
    claimedEvidenceIds = evidences.slice(0, 5).map((evidence) => evidence.evidence_id);
  }

  const review = reviewAnswer({
    text,
    route: "AGENT_LOOP",
    claimed_evidence_ids: claimedEvidenceIds,
    collected_evidence: evidences,
    visible_scopes: scopes,
  });

  return {
    text: review.text,
    evidence_ids: review.evidence_ids,
    content_version: versionFor(review.evidence_ids, evidences, "none"),
    warnings: uniqueStrings([...warnings, ...review.warnings]),
  };
}
