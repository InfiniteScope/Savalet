import type { RequestContext, RouteDecision } from "@savalet/contracts";

/**
 * 确定性规则优先路由器（工作包 B 需进一步扩展规则集并接入 fast 档兜底分类器）。
 * 规则：简单时间/统计直出走 DIRECT_QUERY（0 模型调用）；明确外部相似推荐走 WEB_SEARCH；
 * 全局风格/结构归纳走 CORPUS_PROFILE；其余具体事实默认走 LOCAL_RAG。
 */
export function decideRouteByRules(ctx: RequestContext): RouteDecision {
  const msg = ctx.message.trim();

  if (/(最近更新|最新文章|有多少篇|文章列表|标签列表)/.test(msg)) {
    return {
      route: "DIRECT_QUERY",
      reason: "命中时间或清单类确定性规则，走零模型直出路径",
      planner: "rule",
      needs_web: false,
      budget: {
        model_tier: "none",
        max_steps: 0,
        max_input_tokens: 0,
        max_output_tokens: 0,
        timeout_ms: 2000,
      },
    };
  }

  if (/(类似.*博客|站外|推荐.*网站)/.test(msg)) {
    return {
      route: "WEB_SEARCH",
      reason: "命中站外推荐规则",
      planner: "rule",
      needs_web: true,
      budget: {
        model_tier: "fast",
        max_steps: 2,
        max_input_tokens: 12000,
        max_output_tokens: 1500,
        timeout_ms: 15000,
      },
    };
  }

  if (/(整体风格|主要写什么|项目结构|整体架构)/.test(msg)) {
    return {
      route: "CORPUS_PROFILE",
      reason: "命中全局目录画像规则",
      planner: "rule",
      needs_web: false,
      budget: {
        model_tier: "main",
        max_steps: 2,
        max_input_tokens: 16000,
        max_output_tokens: 2000,
        timeout_ms: 20000,
      },
    };
  }

  return {
    route: "LOCAL_RAG",
    reason: "默认采用局部混合检索与证据问答",
    planner: "rule",
    needs_web: false,
    budget: {
      model_tier: "fast",
      max_steps: 1,
      max_input_tokens: 12000,
      max_output_tokens: 1500,
      timeout_ms: 15000,
    },
  };
}
