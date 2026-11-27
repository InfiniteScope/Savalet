import type { UserProfileCategory, UserProfileEntry, UserProfileExport } from "@savalet/contracts";
import { getDomainLabel, isDomainScope } from "./domains.ts";

export const CATEGORY_TITLES: Record<UserProfileCategory, string> = {
  interest: "研究与关注领域",
  coding_style: "代码与技术栈偏好",
  workflow: "工作与学习习惯",
  communication: "表达与沟通偏好",
  constraint: "边界与约束",
};

const CATEGORY_ORDER: readonly UserProfileCategory[] = [
  "interest",
  "coding_style",
  "workflow",
  "communication",
  "constraint",
];

/** 常见规范键名的中文自然语言标题映射。 */
const KEY_LABELS: Readonly<Record<string, string>> = {
  primary_domains: "核心研究与关注方向",
  knowledge_domains: "核心知识库领域",
  recent_focus: "近期活跃重心",
  dialogue_focus: "近期对话高频主题",
  tech_stack: "主力编程语言与工具栈",
  modeling_tooling: "建模与科研工具栈",
  ui_engineering: "前端与可视化技术栈",
  preferred_languages: "偏好编程语言",
  preferred_language: "偏好编程语言",
  coding_conventions: "编码规范与工程风格",
  code_example_style: "代码示例风格",
  knowledge_workflow: "知识沉淀与文档习惯",
  document_formats: "常用资料载体",
  collaboration_pattern: "与 AI 协作方式",
  note_heading_style: "笔记排版习惯",
  communication_style: "沟通与表达风格",
  domain_communication_style: "本场景回答与讲解偏好",
  explanation_style: "概念讲解与推导偏好",
  chat_tone: "日常互动口吻",
  response_structure: "回答结构偏好",
  answer_structure: "回答结构偏好",
  response_conciseness: "篇幅与信息密度",
  response_depth: "分析深度要求",
  language_preference: "交流语言习惯",
  visual_design_taste: "界面审美与设计倾向",
  engineering_constraints: "工程与性能约束",
  hard_constraints: "核心红线与避坑约束",
  custom_constraints: "个性化约束",
};

/** 检测历史旧版本遗留的哈希键（如 `inferred_24de811a99` / `communication_a1b2c3d4`）。 */
export function isLegacyHashKey(key: string): boolean {
  return /^(inferred|communication|coding_style|interest|workflow|constraint)_[0-9a-f]{6,16}$/i.test(
    key,
  );
}

export function humanizeProfileKey(category: UserProfileCategory, key: string): string {
  const mapped = KEY_LABELS[key];
  if (mapped) return mapped;
  if (isLegacyHashKey(key)) {
    return `${CATEGORY_TITLES[category]}要点`;
  }
  return key;
}

export function cleanScopeList(scopes: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of scopes) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed === "blog-public" ||
      trimmed.startsWith("blog-public:") ||
      trimmed === "ws:blog_public" ||
      trimmed === "ws:ws_blog_public"
    ) {
      continue;
    }
    const canonical = trimmed.startsWith("ws:ws_") ? `ws:${trimmed.slice(6)}` : trimmed;
    const dedupeKey = canonical.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(canonical);
  }
  return result.length > 0 ? result : ["global"];
}

function trimSentenceEnd(text: string): string {
  return text.trim().replace(/[。；;]+$/u, "");
}

function summarizeLeadClause(entry: UserProfileEntry, maxChars = 76): string {
  const clean = entry.value.replace(/\s+/g, " ").trim();
  const firstSentence = clean.split(/[。！？]/u).find((s) => s.trim().length > 0)?.trim() ?? clean;
  if (firstSentence.length <= maxChars) return trimSentenceEnd(firstSentence);
  return `${trimSentenceEnd(firstSentence.slice(0, maxChars))}…`;
}

function buildExecutiveSummary(
  entries: readonly UserProfileEntry[],
  focusDomain: string | null,
): string {
  const byCategory = new Map<UserProfileCategory, UserProfileEntry[]>();
  for (const entry of entries) {
    const list = byCategory.get(entry.category) ?? [];
    list.push(entry);
    byCategory.set(entry.category, list);
  }
  const clauses: string[] = [];
  const pick = (cat: UserProfileCategory, preferredKeys: readonly string[], maxLen: number) => {
    const list = byCategory.get(cat) ?? [];
    if (list.length === 0) return;
    // 导出特定细分场景时，速览优先概括该场景专属条目，再由全局通用条补全。
    const domainScoped = focusDomain ? list.filter((e) => e.scope === focusDomain) : [];
    const pool = domainScoped.length > 0 ? domainScoped : list;
    const chosen = pool.find((e) => preferredKeys.includes(e.key)) ?? pool[0]!;
    clauses.push(summarizeLeadClause(chosen, maxLen));
  };

  pick("interest", ["primary_domains", "recent_focus", "dialogue_focus", "knowledge_domains"], 88);
  pick("coding_style", ["tech_stack", "modeling_tooling", "coding_conventions"], 76);
  pick("communication", ["domain_communication_style", "explanation_style", "communication_style", "response_structure"], 76);
  pick("constraint", ["hard_constraints", "engineering_constraints", "visual_design_taste"], 76);

  if (clauses.length === 0) {
    pick("workflow", ["knowledge_workflow", "collaboration_pattern"], 88);
  }
  return clauses.length > 0 ? `${clauses.join("；")}。` : "";
}

/**
 * 生成自然流畅、像本人向新协作伙伴口述一样易懂的 Agent 画像简报：
 * - 单一细分场景导出时，开头自然引入「先介绍下我的 AI 助手整理出来的我在「XX」方面的偏好：」；
 * - 跨场景汇总时，清晰标注每个条目的生效领域，避免不同场景偏好混为一谈；
 * - 同时保留 `## User Preferences (Scope: ...)` 与标准分类三级标题，确保全部既有下游与测试契约兼容。
 */
export function buildAgentProfileMarkdown(exported: UserProfileExport): string {
  const cleanScopes = cleanScopeList(exported.scope_filter);
  const scopeText = cleanScopes.join(" + ");

  const requestedDomains = cleanScopes.filter((s) => isDomainScope(s));
  const entryDomains = [...new Set(exported.entries.map((e) => e.scope).filter((s) => isDomainScope(s)))];
  const primaryFocusDomain =
    requestedDomains.length === 1
      ? requestedDomains[0]!
      : requestedDomains.length === 0 && entryDomains.length === 1
        ? entryDomains[0]!
        : null;

  if (exported.entries.length === 0) {
    return [
      `## User Preferences (Scope: ${scopeText})`,
      "",
      "_当前范围内暂无已生效的用户画像条目。你可以先开启自动整理或在列表中确认草稿。_",
    ].join("\n");
  }

  const naturalIntro = primaryFocusDomain
    ? `先介绍下我的 AI 助手整理出来的我在「${getDomainLabel(primaryFocusDomain)}」方面的偏好，希望你在接下来的协作中直接贴合这些习惯：`
    : cleanScopes.length === 1 && cleanScopes[0] === "global"
      ? "先介绍下我的 AI 助手整理出来的我的全局通用偏好，希望你在接下来的对话与协作中直接沿用："
      : "先介绍下我的 AI 助手整理出来的我在不同场景下的个人偏好与工作习惯，请结合当前任务场景直接参考：";

  const lines: string[] = [
    naturalIntro,
    "",
    `## User Preferences (Scope: ${scopeText})`,
    "",
  ];

  const summary = buildExecutiveSummary(exported.entries, primaryFocusDomain);
  if (summary.length > 0) {
    lines.push("### 个人画像速览", summary, "");
  }

  const byCategory = new Map<UserProfileCategory, UserProfileEntry[]>();
  for (const entry of exported.entries) {
    const list = byCategory.get(entry.category) ?? [];
    list.push(entry);
    byCategory.set(entry.category, list);
  }

  const hasMultipleDomains =
    new Set(exported.entries.map((e) => e.scope)).size > 1;

  for (const category of CATEGORY_ORDER) {
    const list = byCategory.get(category);
    if (!list || list.length === 0) continue;
    // 同分类下优先展示目标细分领域的专属偏好，再列全局通用偏好
    const ordered = [...list].sort((a, b) => {
      const aSpec = a.scope === primaryFocusDomain ? 0 : a.scope === "global" ? 2 : 1;
      const bSpec = b.scope === primaryFocusDomain ? 0 : b.scope === "global" ? 2 : 1;
      return aSpec - bSpec;
    });
    lines.push(`### ${CATEGORY_TITLES[category]}`);
    for (const entry of ordered) {
      const label = humanizeProfileKey(entry.category, entry.key);
      const draftTag = entry.status === "draft" ? "（待确认）" : "";
      const scopeTag = hasMultipleDomains
        ? `【${getDomainLabel(entry.scope)}】`
        : entry.scope !== "global" && !isDomainScope(entry.scope)
          ? ` [${entry.scope}]`
          : "";
      const cleanVal = entry.value.replace(/\s+/g, " ").trim();
      lines.push(`- ${scopeTag}**${label}**${draftTag}：${cleanVal}`);
    }
    lines.push("");
  }

  const guidePoints: string[] = [];
  if (primaryFocusDomain) {
    guidePoints.push(
      `当前会话聚焦「${getDomainLabel(primaryFocusDomain)}」，优先遵守该场景专属偏好，并叠加全局通用习惯。`,
    );
  }
  if (byCategory.has("communication")) {
    guidePoints.push("直接按上述表达结构、通俗度与中文习惯作答，无需反复寒暄或反问基础背景。");
  }
  if (byCategory.has("coding_style")) {
    guidePoints.push("涉及代码实现与工具选型时，优先对齐上述语言与工具生态。");
  }
  if (byCategory.has("constraint")) {
    guidePoints.push("「边界与约束」为明确红线，提出方案或动手执行时请主动规避其中的禁忌项。");
  }

  if (guidePoints.length > 0) {
    lines.push("### 协作指引");
    for (const point of guidePoints) {
      lines.push(`- ${point}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}
