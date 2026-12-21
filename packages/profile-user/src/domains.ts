/** Compatibility for existing domain IDs. The editor lists only a person's saved
 * scenarios and scopes currently in use. These patterns are not onboarding choices. */
import { practiceFor } from "./practice.ts";

export type BuiltinProfileDomainSlug =
  | "open_source"
  | "math_modeling"
  | "ai_agent"
  | "design_ui"
  | "writing"
  | "casual_chat";

export interface ProfileDomainSpec {
  scope: "global" | `domain:${BuiltinProfileDomainSlug}`;
  slug: "global" | BuiltinProfileDomainSlug;
  label: string;
  short_label: string;
  description: string;
  patterns: readonly RegExp[];
}

// Writing about a technical subject is still a writing task. Keep this separate
// from the noun-only pattern so an explicit action carries extra weight.
export const BLOG_WRITING = /(?:撰写|起草|写)(?:一?篇[^，。！？\n]{0,32})?(?:技术)?博客(?!系统|程序|插件|接口|代码|页面|网站)|(?:博客|博文)(?:提纲|大纲|初稿)/;

export const QUANTITATIVE_TOPIC = /公式|定理|定律|方程|不等式|推导|概率分布|分布函数|统计分析|相关性分析|\b(?:formula|equation|theorem)\b/i;

export const PROFILE_DOMAIN_SPECS: readonly ProfileDomainSpec[] = [
  {
    scope: "global",
    slug: "global",
    label: "全局通用",
    short_label: "全局通用",
    description: "跨所有场景默认生效的基础沟通习惯、个人背景与通用原则",
    patterns: [],
  },
  {
    scope: "domain:open_source",
    slug: "open_source",
    label: "开源项目与代码工程",
    short_label: "开源与工程",
    description: "代码仓库开发、编程语言栈、系统架构、测试与性能约束",
    patterns: [
      /(写(?:一段|一个|个)?(?:函数|程序|代码|脚本)|示例代码|代码示例|编程语言|编写代码|实现(?:一个)?函数|代码审查|代码评审|审查代码|评审代码|审查这段代码|代码走查)/i,
      /\b(python|golang|programming|refactor|debug|code review)\b/i,
      /(开源项目|代码库|源码|软件工程|代码仓库|后端开发|前端开发|编程|代码|单元测试|程序调试|守护进程|数据库|函数式编程|类型安全)/i,
      /\b(git|github|typescript|javascript|rust|cargo|pnpm|node|sqlite|api|docker|linux|react|cli|sdk|monorepo|kotlin|java|swift|ruby|scala|julia)\b/i,
    ],
  },
  {
    scope: "domain:math_modeling",
    slug: "math_modeling",
    label: "数学建模与科研分析",
    short_label: "数学建模与科研",
    description: "定量分析、学术研究与论文研读",
    patterns: [
      QUANTITATIVE_TOPIC,
      /(数学建模|统计建模|优化模型|求解器|约束规划|线性规划|整数规划|动态规划|回归分析|聚类分析|时间序列|数据清洗|显著性检验|灵敏度分析|学术论文|读论文|文献综述|图论)/i,
      /\b(cp-?sat|or-?tools|milp|mip|ilp|ahp|pca|topsis|arima|spss|matlab|latex|bibtex|numpy|pandas|scipy|sklearn|scikit-?learn|arxiv|solver)\b/i,
    ],
  },
  {
    scope: "domain:ai_agent",
    slug: "ai_agent",
    label: "AI 与知识工程",
    short_label: "AI 与 Agent",
    description: "大模型应用、Agent 协作、RAG 检索、MCP 协议、提示词与上下文治理",
    patterns: [
      /(强化学习|上下文工程|代理记忆|Agent\s*工程|reinforcement learning|context engineering)/i,
      /(大模型|人工智能|智能体|多智能体|知识图谱|检索增强|向量检索|提示词|上下文压缩|模型路由|语义归纳|大模型调用|减少\s*llm)/i,
      /\b(llm|rag|agent|mcp|prompt|embedding|transformer|openai|anthropic|deepseek|gemini|claude)\b/i,
    ],
  },
  {
    scope: "domain:design_ui",
    slug: "design_ui",
    label: "界面与视觉设计",
    short_label: "界面与设计",
    description: "WebUI 排版、可视化交互、动效审美、组件层级与可用性体验",
    patterns: [
      /(设置面板|设置页|控件|下拉框|下拉菜单|滚动条|界面|视觉设计|交互设计|页面布局|按钮|动效|配色方案|二级菜单|深色模式|浅色模式|可视化|图谱画布)/i,
      /\b(ui|ux|css|svg|canvas|webui|figma|tailwind|layout|typography|design\s*system)\b/i,
    ],
  },
  {
    scope: "domain:writing",
    slug: "writing",
    label: "写作与内容沉淀",
    short_label: "写作与笔记",
    description: "博客专栏、技术写作风格、读书复盘与个人知识文档排版",
    patterns: [
      BLOG_WRITING,
      /(博客|写作|行文|随笔|专栏|文章结构|交接文档|读书笔记|文章大纲|润色|排版风格)/i,
      /\b(blog|essay|markdown|frontmatter|obsidian|hexo|hugo|readme|handover)\b/i,
    ],
  },
  {
    scope: "domain:casual_chat",
    slug: "casual_chat",
    label: "日常对话与闲聊",
    short_label: "日常闲聊",
    description: "轻松交流、通俗科普、灵感探讨与日常互动的语气节奏",
    patterns: [
      /^(?:你好|您好|嗨|在吗|早安|晚安|谢谢|再见|hello|hi|hey|thanks|陪我聊聊)[!！。.~～?？\s]*$/i,
      /(闲聊|随便聊|聊聊天|日常对话|像朋友一样|聊天氛围|下午好|早上好|晚上好)/i,
    ],
  },
];

const DOMAIN_SPEC_BY_SCOPE = new Map<string, ProfileDomainSpec>(
  PROFILE_DOMAIN_SPECS.map((spec) => [spec.scope, spec]),
);

const DOMAIN_SPEC_BY_SLUG = new Map<string, ProfileDomainSpec>(
  PROFILE_DOMAIN_SPECS.map((spec) => [spec.slug, spec]),
);

export const DOMAIN_SCOPE_PATTERN = /^domain:[a-z0-9_-]{2,40}$/;

export function isDomainScope(scope: string): boolean {
  return DOMAIN_SCOPE_PATTERN.test(scope);
}

/** 将简写 slug（如 `math_modeling`）或完整 scope（`domain:math_modeling` / `global` / `ws:notes`）规范化。 */
export function normalizeProfileScopeInput(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed === "global") return "global";
  if (DOMAIN_SCOPE_PATTERN.test(trimmed)) return trimmed;
  if (DOMAIN_SPEC_BY_SLUG.has(trimmed.toLowerCase())) {
    const spec = DOMAIN_SPEC_BY_SLUG.get(trimmed.toLowerCase())!;
    return spec.scope;
  }
  if (/^ws:[A-Za-z0-9._-]+$/.test(trimmed)) return trimmed;
  return null;
}

export function getDomainLabel(scope: string): string {
  const spec = DOMAIN_SPEC_BY_SCOPE.get(scope);
  if (spec) return spec.label;
  if (/^domain:s_[a-f0-9]{32}$/.test(scope)) return "自定义场景";
  if (scope.startsWith("domain:")) {
    return scope.slice(7).replace(/[_-]+/g, " ");
  }
  if (scope.startsWith("ws:")) {
    return `工作区 ${scope.slice(3)}`;
  }
  return scope;
}

export function getDomainShortLabel(scope: string): string {
  const spec = DOMAIN_SPEC_BY_SCOPE.get(scope);
  if (spec) return spec.short_label;
  return getDomainLabel(scope);
}

/**
 * 零 LLM 场景领域智能分类器：
 * 结合当前文本与可选的上下文文本（例如上一轮提问/助手回复/工作区名），
 * 将一条偏好或对话准确归类到细分场景或 `global`。
 */
export function classifyScenarioDomain(
  primaryText: string,
  contextText = "",
): "global" | `domain:${BuiltinProfileDomainSlug}` {
  const primary = typeof primaryText === "string" ? primaryText : "";
  const practice = practiceFor(primary);
  if (practice === "blog") return "domain:writing";
  if (practice === "paper") return "domain:math_modeling";
  if (practice === "review" || practice === "coding") return "domain:open_source";
  const context = typeof contextText === "string" ? contextText : "";
  const scores = new Map<`domain:${BuiltinProfileDomainSlug}`, number>();

  for (const spec of PROFILE_DOMAIN_SPECS) {
    if (spec.scope === "global" || spec.patterns.length === 0) continue;
    let score = 0;
    for (const pattern of spec.patterns) {
      const primaryMatches = primary.match(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`));
      if (primaryMatches) score += primaryMatches.length * 3;
      if (context) {
        const ctxMatches = context.match(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`));
        if (ctxMatches) score += Math.min(4, ctxMatches.length) * 1.5;
      }
    }
    if (score > 0) {
      scores.set(spec.scope, score);
    }
  }

  if (scores.size === 0) return "global";
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  const [bestScope, bestScore] = ranked[0]!;
  // 只有命中足够明确的场景线索时才下沉到细分领域；否则归为跨场景通用的 global。
  if (bestScore >= 2.5 && bestScore !== ranked[1]?.[1]) return bestScope;
  return "global";
}

/** 判断某句偏好是否显式声明“所有场景/全局/以后所有回答”，若是则优先留在 global。 */
export function isExplicitGlobalDirective(text: string): boolean {
  return /(所有(?:场景|问题|回答|对话)|全局|平时|一般情况|默认(?:都|用)|不管什么情况)/.test(text);
}

/** @deprecated Legacy identifiers for migrations only. Use listScenarios for selection. */
export function allBuiltinDomainScopes(): Array<`domain:${BuiltinProfileDomainSlug}`> {
  return PROFILE_DOMAIN_SPECS.filter(
    (spec): spec is ProfileDomainSpec & { scope: `domain:${BuiltinProfileDomainSlug}` } =>
      spec.scope !== "global",
  ).map((spec) => spec.scope);
}
