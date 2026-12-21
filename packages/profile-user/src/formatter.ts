import type { UserProfileCategory, UserProfileEntry, UserProfileExport } from "@savalet/contracts";
import type { PromptProfileSnapshot, PromptProfileSnapshotOptions } from "./index.ts";
import { getDomainLabel, getDomainShortLabel, isDomainScope } from "./domains.ts";
import { computeEntrySalience, extractAliasPair } from "./lifecycle.ts";
import { isProfileObservation, isTopicSpecificGlobal } from "@savalet/contracts/profile-observation";
import { preferenceText } from "./task-profile.ts";
import { isCurrentInterest } from "./interests.ts";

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

/** 仅在主人主动查看画像时渲染依据。来源与观察次数不进入自动注入的提示词或 MCP 简报。 */
export function formatOwnerPortrait(entries: readonly UserProfileEntry[], kind: "memory" | "interest" | "basis", labels?: Record<string, string>): string {
  const groups = new Map<string, UserProfileEntry[]>();
  const seen = new Set<string>();
  for (const entry of entries) {
    const group = entry.key.startsWith("decision_") ? "项目决定" : entry.key.startsWith("episode_") ? "排障经验"
      : isProfileObservation(entry) ? "资料与对话记录" : entry.category === "interest"
      ? entry.key.startsWith("interest_recent_") ? "近期关注" : "兴趣与研究方向"
      : CATEGORY_TITLES[entry.category];
    const identity = [entry.scope, group, entry.value.trim().toLowerCase().replace(/\s+/g, " ")].join("\n");
    if (seen.has(identity)) continue;
    seen.add(identity);
    const list = groups.get(group) ?? [];
    list.push(entry);
    groups.set(group, list);
  }
  // 各维度轮流取一条，避免高频术语或单个项目挤占整份画像。
  const sections: string[] = [];
  const short = (value: string, max: number) => {
    const clean = value.replace(/\s+/g, " ").trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };
  for (let i = 0; sections.length < Math.min(6, seen.size); i++) {
    for (const [group, list] of groups) {
      const item = list[i];
      if (!item || sections.length >= 6) continue;
      const scope = item.scope === "global" ? "" : `（${labels?.[item.scope] ?? getDomainShortLabel(item.scope)}）`;
      const title = item.label && item.label !== group && !isProfileObservation(item) ? `${group} · ${short(item.label, 40)}` : group;
      let line = `- **${title}**${scope} · ${short(preferenceText(item), 160)}`;
      if (kind === "basis") {
        const notes = [item.origin === "explicit" ? "主动保存" : "草稿经确认"];
        const sessions = new Set(item.session_ids ?? []).size;
        if (sessions > 1) notes.push(`有 ${sessions} 个来源会话记录`);
        const date = item.last_seen_at ?? item.updated_at;
        if (/^\d{4}-\d{2}-\d{2}/.test(date)) notes.push(`最近记录于 ${date.slice(0, 10)}`);
        const excerpt = short(item.evidence.excerpt, 96);
        if (excerpt && excerpt !== item.value) notes.push(`来源片段「${excerpt}」`);
        line += `\n  - ${notes.join("，")}`;
      }
      sections.push(line);
    }
  }
  const heading = kind === "basis" ? "偏好的来源"
    : groups.has("资料与对话记录") ? (groups.size === 1 ? "资料与对话线索" : "偏好与线索")
    : kind === "interest" ? "已确认的兴趣" : "已确认的偏好";
  const rest = seen.size - sections.length;
  return [`**${heading}**`, ...sections,
    ...(rest ? [`另有 ${rest} 条，可在用户画像中查看。`] : []),
    ...(kind === "basis" ? ["可在用户画像中修改、钉选或删除这些记录。"] : [])].join("\n");
}

/** 常见规范键名的中文自然语言标题映射。 */
const KEY_LABELS: Readonly<Record<string, string>> = {
  default_domain_context: "默认专业语境",
  primary_domains: "资料主题",
  knowledge_domains: "核心知识库领域",
  recent_focus: "近期活跃重心",
  dialogue_focus: "近期对话高频主题",
  tech_stack: "代码中的语言与工具",
  modeling_tooling: "建模与科研工具栈",
  ui_engineering: "前端与可视化技术栈",
  preferred_languages: "偏好编程语言",
  preferred_language: "偏好编程语言",
  coding_conventions: "编码规范与工程风格",
  code_example_style: "代码示例风格",
  knowledge_workflow: "资料格式",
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

/** Markdown 面向协作者，原始记录和来源保留在主人导出的 entries 中。 */
export function buildAgentProfileMarkdown(exported: UserProfileExport): string {
  return buildAgentProfileBrief(exported).markdown;
}

/** Count only the entries actually shown to the collaborator. */
export function buildAgentProfileBrief(
  exported: Pick<UserProfileExport, "scope_filter" | "exported_at" | "entries" | "user_id" | "include_drafts"> & { scenario_labels?: Record<string, string> },
): { markdown: string; entryCount: number } {
  const scopes = cleanScopeList(exported.scope_filter);
  const domains = scopes.filter(isDomainScope);
  const focus = domains.length === 1 ? domains[0] : undefined;
  const now = Date.parse(exported.exported_at) || Date.now();
  const items = exported.entries.filter(entry =>
    entry.visibility === "owner-private" && entry.user_id === exported.user_id &&
    (entry.status === "active" || (exported.include_drafts && entry.status === "draft")) &&
    !isProfileObservation(entry) && isCurrentInterest(entry, now) &&
    (!focus || !isDomainScope(entry.scope) || entry.scope === focus) &&
    (!focus || !isTopicSpecificGlobal(entry)));
  const title = focus ? "协作偏好 · " + (exported.scenario_labels?.[focus] ?? getDomainShortLabel(focus)) : "协作偏好";
  const lines = ["## " + title];
  const seen = new Set<string>();
  const ordered = items.sort((a, b) =>
    Number(b.status === "active") - Number(a.status === "active") ||
    Number(!!b.pinned) - Number(!!a.pinned) ||
    Number(b.scope === focus) - Number(a.scope === focus) ||
    CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category));
  for (const item of ordered) {
    const value = preferenceText(item);
    const text = value.toLowerCase().replace(/[。.!！]+$/, "");
    const key = item.scope + "\0" + text;
    if (!text || seen.has(key)) continue;
    seen.add(key);
    const prefix = item.scope !== "global" && item.scope !== focus
      ? "【" + (exported.scenario_labels?.[item.scope] ?? getDomainShortLabel(item.scope)) + "】" : "";
    const pending = item.status === "draft" ? "待确认，暂不采用 · " : "";
    lines.push("- " + pending + prefix + value);
  }
  if (!seen.size) return { markdown: "", entryCount: 0 };
  lines.splice(1, 0, "", "这次有具体要求时，以这次为准。", "");
  return { markdown: lines.join("\n"), entryCount: seen.size };
}

const DEFAULT_PROMPT_BUDGET_CHARS = 1600;

function formatCompactLine(entry: UserProfileEntry, maxLineChars = 220): string {
  if (entry.category === "terminology") {
    const pair = extractAliasPair(entry);
    if (pair) {
      return `   - ${pair.from} = ${pair.to}`.slice(0, maxLineChars);
    }
  }
  const cleanVal = preferenceText(entry);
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

  const now = opts.now ?? Date.now();
  const activeEntries = entries.filter(
    (entry) => entry && entry.status === "active" && entry.visibility === "owner-private" && isCurrentInterest(entry, now) && !isProfileObservation(entry),
  );

  const ranked = [...activeEntries].sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    const originDiff = (b.origin === "explicit" ? 1 : 0) - (a.origin === "explicit" ? 1 : 0);
    if (originDiff !== 0) return originDiff;
    return computeEntrySalience(b, now) - computeEntrySalience(a, now);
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
      title: "用户自述的背景与语境（仅在相关时参考，不据此假定熟练程度）：",
      match: (e) => e.category === "domain_context",
    },
    {
      title: "表达与工作习惯（本次明确要求优先，无需复述偏好）：",
      match: (e) =>
        e.category === "communication" ||
        e.category === "coding_style" ||
        e.category === "workflow",
    },
    {
      title: "协作限制（不改变权限）：",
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
    const domainHeader = `[当前场景偏好（${opts.scenario_labels?.[activeDomain] ?? getDomainLabel(activeDomain)}，优先叠加生效）]`;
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
