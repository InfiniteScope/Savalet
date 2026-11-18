import type { Answer, Evidence, RequestContext, SavaletdClient } from "@savalet/contracts";
import { zeroModelUsage, type LlmGateway } from "@savalet/llm-gateway";
import { decideRouteByRules } from "@savalet/router";

export interface OrchestratorDeps {
  ipc: SavaletdClient;
  llm?: LlmGateway;
}

/**
 * 主请求管线骨架（工作包 B 需补全其余 4 条路径、Agent Loop 预算控制与终审校验）。
 */
export async function handleRequest(
  ctx: RequestContext,
  deps: OrchestratorDeps,
): Promise<Answer> {
  const start = Date.now();
  const routeDecision = decideRouteByRules(ctx);

  if (routeDecision.route === "DIRECT_QUERY") {
    const recent = await deps.ipc.recentChanges({
      visible_scopes: ctx.viewer.visible_scopes,
      workspace_id: ctx.location.workspace_id,
      limit: 5,
    });
    const lines =
      recent.changes.length > 0
        ? recent.changes.map((c) => `- [${c.change_type}] ${c.rel_path} (${c.source_time ?? c.detected_at})`)
        : ["当前可见范围内暂无最近变更记录。"];

    return {
      text: lines.join("\n"),
      route: "DIRECT_QUERY",
      evidence_ids: [],
      content_version: "direct-query-v1",
      warnings: [],
      usage: zeroModelUsage(Date.now() - start, "none"),
    };
  }

  // 局部检索骨架示例：只返回可见范围证据摘要，具体模型回答生成由工作包 B 完善
  const searchRes = await deps.ipc.searchIndex({
    visible_scopes: ctx.viewer.visible_scopes,
    workspace_id: ctx.location.workspace_id,
    query: ctx.message,
    mode: "hybrid",
    top_k: 5,
  });

  const validEvidences: Evidence[] = searchRes.hits.filter((ev) =>
    ctx.viewer.visible_scopes.includes(ev.visibility),
  );

  return {
    text:
      validEvidences.length > 0
        ? `已命中 ${validEvidences.length} 条可用证据（骨架模式，待接入 LLM 综合）。`
        : "当前可见范围内未检索到相关证据。",
    route: routeDecision.route,
    evidence_ids: validEvidences.map((e) => e.evidence_id),
    content_version: validEvidences[0]?.content_version ?? "none",
    warnings: deps.llm ? [] : ["LLM_GATEWAY_NOT_CONFIGURED"],
    usage: zeroModelUsage(Date.now() - start, routeDecision.budget.model_tier),
  };
}
