import type { UserProfileCategory, UserProfileEntry, UserProfileExport } from "@savalet/contracts";
import type { PromptProfileSnapshot, PromptProfileSnapshotOptions } from "./index.ts";
import { getDomainLabel, isDomainScope } from "./domains.ts";
import { computeEntrySalience, extractAliasPair } from "./lifecycle.ts";

export const CATEGORY_TITLES: Record<UserProfileCategory, string> = {
  terminology: "个人术语与简称",
  domain_context: "默认专业语境",
  interest: "研究与关注领域",
  coding_style: "代码与技术栈偏好",
  workflow: "工作与学习习惯",
  communication: "表达与沟通偏好",
  constraint: "边界与约束",
};

const CATEGORY_ORDER: readonly UserProfileCategory[] = [
  "terminology",
  "domain_context",
  "communication",
  "coding_style",
  "constraint",
  "workflow",
  "interest",
];

/** 常见规范键名的中文自然语言标题映射。 */
const KEY_LABELS: Readonly<Record<string, string>> = {
  default_domain_context: "默认专业语境",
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

/** 检测历史旧版本遗留的哈希键（如 `inferred_24de811a99` / `explicit_a1b2c3d4`）。 */
export function isLegacyHashKey(key: string): boolean {
  return /^(inferred|explicit|terminology|domain_context|communication|coding_style|interest|workflow|constraint)_[0-9a-f]{6,16}$/i.test(
    key,
  );
}

export function humanizeProfileKey(
  category: UserProfileCategory,
  key: string,
  label?: string,
): string {
  if (typeof label === "string" && label.trim().length > 0) {
    return label.trim();
  }
  const mapped = KEY_LABELS[key];
  if (mapped) return mapped;
  if (key.startsWith("term_")) {
    return key.slice(5).toUpperCase();
  }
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
    // 导出特定细分场景时，速览优先概括该场景专属条目，再由全局通用条补全；手动显式条目优先。
    const domainScoped = focusDomain ? list.filter((e) => e.scope === focusDomain) : [];
    const pool = domainScoped.length > 0 ? domainScoped : list;
    const chosen =
      pool.find((e) => e.pinned || e.origin === "explicit") ??
      pool.find((e) => preferredKeys.includes(e.key)) ??
      pool[0]!;
    clauses.push(summarizeLeadClause(chosen, maxLen));
  };

  pick("domain_context", ["default_domain_context"], 72);
  pick("interest", ["primary_domains", "recent_focus", "dialogue_focus", "knowledge_domains"], 88);
  pick("coding_style", ["tech_stack", "modeling_tooling", "coding_conventions"], 76);
  pick("communication", ["response_structure", "domain_communication_style", "explanation_style", "communication_style"], 76);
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
 * - 同分类下手动设定与钉选条目排在系统归纳之前；
 * - 保留 `## User Preferences (Scope: ...)` 与标准分类三级标题，确保全部既有下游与测试契约兼容。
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
      "_当前范围内暂无已生效的用户画像条目。你可以手动添加偏好或在待审建议中采纳。_",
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
    // 同分类下：钉选 -> 手动显式 -> 目标细分领域 -> 显著性降序
    const ordered = [...list].sort((a, b) => {
      const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      if (pinDiff !== 0) return pinDiff;
      const originDiff = (b.origin === "explicit" ? 1 : 0) - (a.origin === "explicit" ? 1 : 0);
      if (originDiff !== 0) return originDiff;
      const aSpec = a.scope === primaryFocusDomain ? 0 : a.scope === "global" ? 2 : 1;
      const bSpec = b.scope === primaryFocusDomain ? 0 : b.scope === "global" ? 2 : 1;
      if (aSpec !== bSpec) return aSpec - bSpec;
      return computeEntrySalience(b) - computeEntrySalience(a);
    });
    lines.push(`### ${CATEGORY_TITLES[category]}`);
    for (const entry of ordered) {
      const draftTag = entry.status === "draft" ? "（待确认）" : "";
      const scopeTag = hasMultipleDomains
        ? `【${getDomainLabel(entry.scope)}】`
        : entry.scope !== "global" && !isDomainScope(entry.scope)
          ? ` [${entry.scope}]`
          : "";
      const cleanVal = entry.value.replace(/\s+/g, " ").trim();
      if (category === "terminology") {
        const pair = extractAliasPair(entry);
        if (pair) {
          lines.push(`- ${scopeTag}**${pair.from}** = ${pair.to}${draftTag}`);
          continue;
        }
      }
      const label = humanizeProfileKey(entry.category, entry.key, entry.label);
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
  if (byCategory.has("terminology")) {
    guidePoints.push("遇到上述个人术语与简称时请直接按映射理解并自然沿用，无需反复确认含义。");
  }
  if (byCategory.has("domain_context")) {
    guidePoints.push("遇到多义专业名词时优先按「默认专业语境」理解，直接进入专业讨论。");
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

const DEFAULT_PROMPT_BUDGET_CHARS = 1600;

function formatCompactLine(entry: UserProfileEntry, maxLineChars = 220): string {
  if (entry.category === "terminology") {
    const pair = extractAliasPair(entry);
    if (pair) {
      return `   - ${pair.from} = ${pair.to}`.slice(0, maxLineChars);
    }
  }
  const cleanVal = entry.value.replace(/\s+/g, " ").trim();
  const label = typeof entry.label === "string" && entry.label.trim().length > 0
    ? entry.label.trim()
    : "";
  const body = label.length > 0 && !cleanVal.includes(label) ? `${label}：${cleanVal}` : cleanVal;
  return `   - ${body.length > maxLineChars - 5 ? `${body.slice(0, maxLineChars - 6)}…` : body}`;
}

/**
 * Hermes 风格的有界、高执行力提示词画像编译器：
 * - 将 `core_block`（会话内稳定的钉选/术语/专业语境/全局风格与红线）与
 *   `domain_block`（按当轮话题动态匹配的细分场景增量）拆开，兼顾 KV 前缀缓存命中率与精准个性化；
 * - 严格控制在 `max_chars`（默认 1600 字）预算内，按 `pinned -> explicit -> salience` 精选最高价值条目；
 * - 同时提取 `active_aliases`，供主人 RAG 检索前做零模型简称扩展。
 */
export function formatPromptProfileSnapshot(
  entries: readonly UserProfileEntry[],
  opts: PromptProfileSnapshotOptions = {},
): PromptProfileSnapshot {
  const budgetChars = Math.max(
    320,
    Math.min(6000, Math.floor(opts.max_chars ?? DEFAULT_PROMPT_BUDGET_CHARS)),
  );
  const activeDomain =
    typeof opts.active_domain === "string" && isDomainScope(opts.active_domain)
      ? opts.active_domain
      : null;

  const activeEntries = entries.filter(
    (entry) => entry && entry.status === "active" && entry.visibility === "owner-private",
  );

  const ranked = [...activeEntries].sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    const originDiff = (b.origin === "explicit" ? 1 : 0) - (a.origin === "explicit" ? 1 : 0);
    if (originDiff !== 0) return originDiff;
    return computeEntrySalience(b) - computeEntrySalience(a);
  });

  // 收集全部活跃术语简称（全局可用，用于查询扩展与提示词首要段落）
  const activeAliases: Array<{ from: string; to: string }> = [];
  const seenAlias = new Set<string>();
  for (const entry of ranked) {
    if (entry.category !== "terminology") continue;
    const pair = extractAliasPair(entry);
    if (!pair) continue;
    const key = pair.from.toLowerCase();
    if (seenAlias.has(key)) continue;
    seenAlias.add(key);
    activeAliases.push(pair);
  }

  if (ranked.length === 0) {
    return {
      core_block: "",
      domain_block: "",
      injected_count: 0,
      used_chars: 0,
      budget_chars: budgetChars,
      active_aliases: activeAliases,
    };
  }

  // 分离核心条目（稳定前缀）与当前场景增量（动态后缀）
  const corePool = ranked.filter(
    (e) =>
      e.pinned === true ||
      e.category === "terminology" ||
      e.category === "domain_context" ||
      !isDomainScope(e.scope),
  );
  const coreIds = new Set(corePool.map((e) => e.entry_id));
  const domainPool = activeDomain
    ? ranked.filter((e) => e.scope === activeDomain && !coreIds.has(e.entry_id))
    : [];

  const coreSectionsSpec: Array<{
    title: string;
    match: (e: UserProfileEntry) => boolean;
  }> = [
    {
      title: "个人术语与简称（主动识别并自然沿用，无需反问）：",
      match: (e) => e.category === "terminology",
    },
    {
      title: "默认专业语境（遇到歧义术语优先按此语境理解，跳过入门科普）：",
      match: (e) => e.category === "domain_context",
    },
    {
      title: "回答风格与工程习惯（直接按此执行，不要提及「根据你的画像」）：",
      match: (e) =>
        e.category === "communication" ||
        e.category === "coding_style" ||
        e.category === "workflow",
    },
    {
      title: "硬性边界与约束（严禁违背）：",
      match: (e) => e.category === "constraint",
    },
    {
      title: "关注方向（仅在当前话题直接相关时用于校准深度，无关时完全忽略）：",
      match: (e) => e.category === "interest",
    },
  ];

  const coreHeader = "[主人个人画像与协作基准（仅主人可见，静默生效，不得扩大可见范围）]";
  const domainReserve = domainPool.length > 0 ? Math.min(420, Math.floor(budgetChars * 0.28)) : 0;
  const coreBudget = Math.max(240, budgetChars - domainReserve);

  const coreLines: string[] = [coreHeader];
  let coreChars = coreHeader.length;
  let injectedCount = 0;
  let sectionIndex = 0;

  for (const spec of coreSectionsSpec) {
    const items = corePool.filter(spec.match);
    if (items.length === 0) continue;
    const sectionHeader = `${sectionIndex + 1}. ${spec.title}`;
    const acceptedLines: string[] = [];
    let tentativeChars = coreChars + 1 + sectionHeader.length;
    for (const item of items) {
      const line = formatCompactLine(item);
      if (tentativeChars + 1 + line.length > coreBudget) {
        if (acceptedLines.length === 0 && coreBudget - tentativeChars > 36) {
          const room = coreBudget - tentativeChars - 1;
          acceptedLines.push(`${line.slice(0, Math.max(12, room - 1))}…`);
          tentativeChars += 1 + acceptedLines[acceptedLines.length - 1]!.length;
          injectedCount += 1;
        }
        break;
      }
      acceptedLines.push(line);
      tentativeChars += 1 + line.length;
      injectedCount += 1;
    }
    if (acceptedLines.length > 0) {
      sectionIndex += 1;
      coreLines.push(sectionHeader, ...acceptedLines);
      coreChars = tentativeChars;
    }
  }

  const coreBlock = injectedCount > 0 ? coreLines.join("\n") : "";
  const remainingBudget = Math.max(0, budgetChars - coreBlock.length);

  let domainBlock = "";
  if (activeDomain && domainPool.length > 0 && remainingBudget >= 80) {
    const domainHeader = `[当前场景偏好（${getDomainLabel(activeDomain)}，优先叠加生效）]`;
    const dLines: string[] = [domainHeader];
    let dChars = domainHeader.length;
    let domainAdded = 0;
    for (const item of domainPool) {
      const line = formatCompactLine(item);
      if (dChars + 1 + line.length > remainingBudget) break;
      dLines.push(line);
      dChars += 1 + line.length;
      domainAdded += 1;
      injectedCount += 1;
    }
    if (domainAdded > 0) {
      domainBlock = dLines.join("\n");
    }
  }

  const usedChars = coreBlock.length + domainBlock.length;
  return {
    core_block: coreBlock,
    domain_block: domainBlock,
    injected_count: injectedCount,
    used_chars: usedChars,
    budget_chars: budgetChars,
    active_aliases: activeAliases,
  };
}
