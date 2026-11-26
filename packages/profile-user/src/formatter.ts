import type { UserProfileCategory, UserProfileEntry, UserProfileExport } from "@savalet/contracts";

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

/** 常见规范键名的中文自然语言标题映射，让导出的 Markdown 读起来像一份专业人物简报而非数据库 dump。 */
const KEY_LABELS: Readonly<Record<string, string>> = {
  primary_domains: "核心研究与关注方向",
  knowledge_domains: "核心知识库领域",
  recent_focus: "近期活跃重心",
  dialogue_focus: "近期对话高频主题",
  tech_stack: "主力编程语言与工具栈",
  preferred_languages: "偏好编程语言",
  preferred_language: "偏好编程语言",
  coding_conventions: "编码规范与工程风格",
  code_example_style: "代码示例风格",
  knowledge_workflow: "知识沉淀与文档习惯",
  document_formats: "常用资料载体",
  collaboration_pattern: "与 AI 协作方式",
  note_heading_style: "笔记排版习惯",
  communication_style: "沟通与表达风格",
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

export function humanizeProfileKey(category: UserProfileCategory, key: string): string {
  const mapped = KEY_LABELS[key];
  if (mapped) return mapped;
  // 旧版启发式生成的 `communication_a1b2c3d4` 哈希键转为可读标签
  if (/^(communication|coding_style|interest|workflow|constraint)_[0-9a-f]{8}$/.test(key)) {
    return `${CATEGORY_TITLES[category]}要点`;
  }
  return key;
}

export function cleanScopeList(scopes: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of scopes) {
    if (
      raw === "blog-public" ||
      raw.startsWith("blog-public:") ||
      raw === "ws:blog_public" ||
      raw === "ws:ws_blog_public"
    ) {
      continue;
    }
    const canonical = raw.startsWith("ws:ws_") ? `ws:${raw.slice(6)}` : raw;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    result.push(canonical);
  }
  return result.length > 0 ? result : ["global"];
}

function trimSentenceEnd(text: string): string {
  return text.trim().replace(/[。；;]+$/u, "");
}

function summarizeLeadClause(entry: UserProfileEntry, maxChars = 76): string {
  const clean = entry.value.replace(/\s+/g, " ").trim();
  // 取第一句高信息密度概括，避免速览段落过长
  const firstSentence = clean.split(/[。！？]/u).find((s) => s.trim().length > 0)?.trim() ?? clean;
  if (firstSentence.length <= maxChars) return trimSentenceEnd(firstSentence);
  return `${trimSentenceEnd(firstSentence.slice(0, maxChars))}…`;
}

/**
 * 程序化拼接一段自然流畅的“个人画像速览”（0 LLM 调用）：
 * 严格基于已导出条目本身提炼，绝不虚构未在条目中出现的技术栈或背景。
 */
function buildExecutiveSummary(byCategory: ReadonlyMap<UserProfileCategory, UserProfileEntry[]>): string {
  const clauses: string[] = [];

  const interests = byCategory.get("interest") ?? [];
  const primaryInterest =
    interests.find((e) => e.key === "primary_domains" || e.key === "knowledge_domains") ?? interests[0];
  if (primaryInterest) {
    clauses.push(summarizeLeadClause(primaryInterest, 92));
  }

  const coding = byCategory.get("coding_style") ?? [];
  const primaryCoding = coding.find((e) => e.key === "tech_stack") ?? coding[0];
  if (primaryCoding) {
    clauses.push(summarizeLeadClause(primaryCoding, 78));
  }

  const comm = byCategory.get("communication") ?? [];
  const primaryComm =
    comm.find((e) => e.key === "communication_style" || e.key === "response_structure") ?? comm[0];
  if (primaryComm) {
    clauses.push(summarizeLeadClause(primaryComm, 78));
  }

  const constraints = byCategory.get("constraint") ?? [];
  if (constraints.length > 0) {
    clauses.push(summarizeLeadClause(constraints[0]!, 78));
  }

  if (clauses.length === 0) {
    const workflow = byCategory.get("workflow") ?? [];
    if (workflow.length > 0) {
      clauses.push(summarizeLeadClause(workflow[0]!, 90));
    }
  }

  return clauses.length > 0 ? `${clauses.join("；")}。` : "";
}

/**
 * 生成“一次复制，就让别的 Agent 立刻懂你”的自然语言 Markdown 画像简报。
 * 同时保留 `## User Preferences (Scope: ...)` 与标准分类三级标题，兼容既有下游解析与测试契约。
 */
export function buildAgentProfileMarkdown(exported: UserProfileExport): string {
  const cleanScopes = cleanScopeList(exported.scope_filter);
  const scopeText = cleanScopes.join(" + ");

  const lines: string[] = [
    `## User Preferences (Scope: ${scopeText})`,
    "",
  ];

  if (exported.entries.length === 0) {
    lines.push("_暂无已生效的用户画像条目。建议先点击「从知识库归纳画像」或手动补充核心偏好。_");
    return lines.join("\n");
  }

  const byCategory = new Map<UserProfileCategory, UserProfileEntry[]>();
  for (const entry of exported.entries) {
    const list = byCategory.get(entry.category) ?? [];
    list.push(entry);
    byCategory.set(entry.category, list);
  }

  lines.push(
    "> **使用说明（给外部 AI Agent）**：以下是我通过 Savalet（知侍）整理的个人知识背景、技术习惯与沟通约束。请直接据此调整你的回答深度、示例技术栈与表达风格，无需反复寒暄或反问基础背景。",
    "",
  );

  const summary = buildExecutiveSummary(byCategory);
  if (summary.length > 0) {
    lines.push("### 个人画像速览", summary, "");
  }

  for (const category of CATEGORY_ORDER) {
    const list = byCategory.get(category);
    if (!list || list.length === 0) continue;
    lines.push(`### ${CATEGORY_TITLES[category]}`);
    for (const entry of list) {
      const label = humanizeProfileKey(entry.category, entry.key);
      const draftTag = entry.status === "draft" ? "（待确认草稿）" : "";
      const scopeTag = entry.scope !== "global" ? ` [${entry.scope}]` : "";
      const cleanVal = entry.value.replace(/\s+/g, " ").trim();
      lines.push(`- **${label}**${scopeTag}${draftTag}：${cleanVal}`);
    }
    lines.push("");
  }

  // 动态拼装贴合当前画像条目的协作指引，绝不提及条目中未涉及的领域
  const guidePoints: string[] = [];
  if (byCategory.has("communication")) {
    guidePoints.push("严格贴合「表达与沟通偏好」中的结构、篇幅与语言习惯作答。");
  }
  if (byCategory.has("coding_style")) {
    guidePoints.push("涉及代码实现与方案选型时，优先对齐「代码与技术栈偏好」中的语言与生态。");
  }
  if (byCategory.has("interest") || byCategory.has("workflow")) {
    guidePoints.push("结合「研究与关注领域」与「工作与学习习惯」，直接进入高信息密度讨论，少做入门级铺垫。");
  }
  if (byCategory.has("constraint")) {
    guidePoints.push("「边界与约束」为明确红线，回答与执行方案时须主动规避其中的禁忌项。");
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
