/**
 * Savalet 用户画像工作台（Optical Emerald v2.5 · Swiss/Bauhaus 极简版）。
 *
 * 设计原则：
 * - 零重复横幅与说明墙，信息密度克制、按 7 类清晰分组；
 * - 「手动设定（优先·不覆盖）」与「系统演进归纳」在排序与视觉边界上明确区分；
 * - 「术语与简称」采用双栏词汇表卡片与快捷别称表单，无需填写技术键名；
 * - 「待审建议」不打扰，支持永久忽略与底部可折叠「已忽略记录」抽屉恢复；
 * - 严格遵守 CSP：全文件零内联样式、零直连 fetch。
 */

import { isProfileObservation, isTopicSpecificGlobal, matchingPreference, profileDisplayText } from "@savalet/contracts/profile-observation";
import { ApiError } from "../lib/api.ts";
import { manualPreference, newManualKey, profileSourceLabel, type PreferenceForm } from "../lib/manual-profile.ts";
import "./ProfileView.css";
import { Markdown } from "./Markdown.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ManualProfileInput,
  ProfileEntry,
  ProfileEntryPatch,
  ProfilePromptBudget,
  UserProfileCategory,
  WorkspaceInfo,
} from "../lib/types.ts";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  EditIcon,
  EyeIcon,
  PinIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ShieldIcon,
  TrashIcon,
} from "./icons.tsx";

export interface ProfileSectionProps {
  en?: boolean;
  entries: ProfileEntry[];
  promptBudget?: ProfilePromptBudget | null;
  loading: boolean;
  synthesizing?: boolean;
  canManage: boolean;
  workspaces: WorkspaceInfo[];
  onBackToChat?: () => void;
  onRefresh: () => void;
  onSynthesizeFromKnowledge?: (mode?: "programmatic" | "hybrid") => void;
  onReview: (entryId: string, action: "confirm" | "reject") => void;
  onBatchReview?: (entryIds: string[], action: "confirm" | "reject") => void;
  onCopyAgentBrief?: (overrideScope?: string) => Promise<boolean>;
  onDeleteEntry?: (entryId: string, options?: { purgeTombstone?: boolean }) => void;
  onUpdateEntry?: (entryId: string, patch: ProfileEntryPatch) => Promise<void>;
  onRestoreEntry?: (entryId: string, targetStatus?: "active" | "draft") => Promise<void>;
  onCleanupLegacyEntries?: (entryIds: string[]) => void;
  reviewingId: string | null;
  onAddEntry: (input: ManualProfileInput) => Promise<void>;
  exportScope: string;
  onExportScopeChange: (scope: string) => void;
  includeDrafts: boolean;
  onIncludeDraftsChange: (include: boolean) => void;
  onExport: (format: "json" | "markdown", mode?: "preview" | "download") => void;
  onCloseExportPreview?: () => void;
  exportPreview: { format: "json" | "markdown"; text: string } | null;
  exporting: boolean;
}

interface CategorySpec {
  id: UserProfileCategory;
  label: string;
  en: string;
  placeholder: string;
  placeholderEn: string;
}

const CATEGORIES: readonly CategorySpec[] = [
  {
    id: "terminology",
    label: "术语与简称",
    en: "Terms & aliases",
    placeholderEn: "DSH means DeepSeekHarness",
    placeholder: "如：DSH 指 DeepSeekHarness",
  },
  {
    id: "domain_context",
    label: "专业语境",
    en: "Background",
    placeholderEn: "I know electronics. Use circuits as analogies for new concepts.",
    placeholder: "如：提到技术术语时默认按计算机 / 电子信息语境理解，跳过基础科普",
  },
  {
    id: "communication",
    label: "回答风格",
    en: "Answer style",
    placeholderEn: "When explaining a concept, start with a familiar example, then introduce the formula.",
    placeholder: "比如，讲新概念时先举个生活中的例子，再解释公式。",
  },
  {
    id: "coding_style",
    label: "工程习惯",
    en: "Coding habits",
    placeholderEn: "Use TypeScript for new examples and follow the project’s existing conventions.",
    placeholder: "如：代码示例优先 TypeScript / Rust，保持小模块清晰边界",
  },
  {
    id: "interest",
    label: "关注领域",
    en: "Interests",
    placeholderEn: "I follow research on local knowledge bases and information retrieval.",
    placeholder: "如：本地知识工程、AI Agent 编排与数学建模",
  },
  {
    id: "workflow",
    label: "工作流",
    en: "Workflow",
    placeholderEn: "Before editing code, describe what will change. Afterwards, tell me what you tested.",
    placeholder: "如：修改代码前先列出影响面与验证步骤",
  },
  {
    id: "constraint",
    label: "硬性边界",
    en: "Boundaries",
    placeholderEn: "When editing my notes, keep direct quotes unchanged.",
    placeholder: "如：禁止编造不存在的 API、文件路径或测试数据",
  },
];

const CATEGORY_MAP = new Map<string, CategorySpec>(CATEGORIES.map((c) => [c.id, c]));

const EMPTY_PREFERENCE: PreferenceForm = {
  category: "communication", scope: "", label: "", value: "", aliasFrom: "", aliasTo: "", pinned: false,
};

interface PresetTemplate {
  category: UserProfileCategory;
  chipLabel: string;
  aliasFrom?: string;
  aliasTo?: string;
  value: string;
  scope?: string;
  starter?: boolean;
}

function preferenceExamples(en: boolean): PresetTemplate[] {
  return [
    {
      category: "communication", starter: true,
      chipLabel: en ? "Explaining concepts" : "怎么讲概念",
      value: en ? "When explaining a new concept, start with an everyday example. Explain the formula after I get the idea."
        : "讲新概念时，先用生活中的例子讲清直觉，再推公式。",
    },
    {
      category: "domain_context", starter: true,
      chipLabel: en ? "My background" : "我熟悉的领域",
      value: en ? "I know electronics. When introducing a new topic, use circuits for analogies where they fit."
        : "我熟悉电子电路。讲陌生领域的知识时，有合适的地方可以用电路打比方。",
    },
    {
      category: "constraint", starter: true, scope: "domain:writing",
      chipLabel: en ? "Editing boundaries" : "改稿时要保留什么",
      value: en ? "When editing my drafts, keep my voice and examples. Don't add experiences I haven't described."
        : "帮我改稿时，保留我的语气和原来的例子，不要替我编个人经历。",
    },
    {
      category: "workflow", starter: true,
      chipLabel: en ? "How to work with me" : "做事顺序",
      value: en ? "Before reorganizing my notes, show me the proposed outline and wait for me to confirm."
        : "整理笔记时，先列出你打算怎么分组，等我确认了再改。",
    },
    {
      category: "communication",
      chipLabel: en ? "Comparing options" : "对比方案",
      value: en ? "When comparing options, give me your recommendation first, then a table of trade-offs."
        : "比较几个方案时，先告诉我你推荐哪个，再用表格列出取舍。",
    },
    {
      category: "terminology", chipLabel: "DSH → DeepSeekHarness",
      aliasFrom: "DSH", aliasTo: "DeepSeekHarness", value: "",
    },
    {
      category: "terminology", chipLabel: "SV → Savalet",
      aliasFrom: "SV", aliasTo: "Savalet", value: "",
    },
    {
      category: "domain_context",
      chipLabel: en ? "Computing & electronics" : "默认计算机/电子信息语境",
      value: en ? "Interpret technical terms in the context of computing and electronics unless I say otherwise."
        : "没有特别说明时，默认按计算机与电子信息工程的语境理解术语。",
    },
    {
      category: "coding_style", scope: "domain:open_source",
      chipLabel: en ? "Code examples" : "代码示例",
      value: en ? "Use TypeScript for standalone examples. When editing an existing project, follow its conventions."
        : "单独举例时我喜欢看 TypeScript，修改现有项目时沿用项目的语言和风格。",
    },
    {
      category: "interest",
      chipLabel: en ? "Research interests" : "最近关注的方向",
      value: en ? "I follow research on knowledge retrieval, especially how to evaluate the quality of citations."
        : "我关注知识库检索，尤其想了解怎么评估引用是否真的支持结论。",
    },
  ];
}

interface DomainSpec {
  scope: string;
  label: string;
  en: string;
}

const SCENARIO_DOMAINS: readonly DomainSpec[] = [
  { scope: "global", label: "全局通用", en: "All tasks" },
  { scope: "domain:open_source", label: "开源与工程", en: "Open source & engineering" },
  { scope: "domain:math_modeling", label: "数学建模与科研", en: "Modeling & research" },
  { scope: "domain:ai_agent", label: "AI 与 Agent", en: "AI & agents" },
  { scope: "domain:design_ui", label: "界面与设计", en: "UI & design" },
  { scope: "domain:writing", label: "写作与笔记", en: "Writing & notes" },
  { scope: "domain:casual_chat", label: "日常闲聊", en: "Casual chat" },
];

const LEGACY_KEY_TITLES: Record<string, string> = {
  primary_domains: "核心关注方向",
  knowledge_domains: "知识库主题",
  recent_focus: "近期重心",
  dialogue_focus: "高频对话主题",
  tech_stack: "主力技术栈",
  modeling_tooling: "建模与科研工具",
  ui_engineering: "前端与可视化栈",
  preferred_languages: "偏好语言",
  preferred_language: "偏好语言",
  coding_conventions: "编码规范",
  code_example_style: "代码示例风格",
  knowledge_workflow: "知识沉淀习惯",
  document_formats: "常用资料载体",
  collaboration_pattern: "AI 协作方式",
  communication_style: "沟通风格",
  domain_communication_style: "场景回答偏好",
  explanation_style: "讲解偏好",
  chat_tone: "互动语气",
  response_structure: "回答结构",
  answer_structure: "回答结构",
  response_conciseness: "信息密度",
  response_depth: "分析深度",
  language_preference: "交流语言",
  visual_design_taste: "审美倾向",
  engineering_constraints: "工程约束",
  hard_constraints: "核心红线",
  custom_constraints: "自定义约束",
};

function entryDisplayTitle(entry: ProfileEntry): string | null {
  if (isProfileObservation(entry)) return null;
  if (entry.label && entry.label.trim().length > 0) return entry.label.trim();
  const mapped = LEGACY_KEY_TITLES[entry.key];
  if (mapped) return mapped;
  return null;
}

function parseTerminologyPair(entry: ProfileEntry): { from: string; to: string } | null {
  const metaFrom = entry.meta?.alias_from?.trim();
  const metaTo = entry.meta?.alias_to?.trim();
  if (metaFrom && metaTo) return { from: metaFrom, to: metaTo };

  const source = (entry.label || entry.value || "").trim();
  const arrowMatch = source.match(/^([^\s→=>=：:]{1,32})\s*(?:→|->|=>|=|指|简称|代表)\s*(.+)$/);
  if (arrowMatch && arrowMatch[1] && arrowMatch[2]) {
    return { from: arrowMatch[1].trim(), to: arrowMatch[2].trim() };
  }
  return null;
}

function isManualEntry(entry: ProfileEntry): boolean {
  return (
    entry.origin === "explicit" ||
    entry.origin === "manual" ||
    entry.evidence?.source_session_id === "manual_webui"
  );
}

function isLegacyNoiseEntry(entry: ProfileEntry): boolean {
  const isLegacyKey =
    /^(inferred|communication|coding_style|interest|workflow|constraint)_[0-9a-f]{6,16}$/i.test(
      entry.key,
    );
  if (!isLegacyKey) return false;
  const val = entry.value.trim();
  return /[？?]$/.test(val) || /(有哪些|有什么|是什么|怎么|如何|举例说明|请举例)/.test(val);
}

function formatCompactAge(iso: string | undefined, en: boolean): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 5) return en ? "Just now" : "刚刚";
  const suffix = en ? "ago" : "前";
  if (diffMin < 60) return `${diffMin}m ${suffix}`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ${suffix}`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}d ${suffix}`;
  return `${Math.floor(diffDay / 30)}mo ${suffix}`;
}

function formatLearningSignal(entry: ProfileEntry, en: boolean): string {
  const parts: string[] = [];
  if (entry.key.startsWith("interest_recent_") && !entry.pinned) {
    const elapsed = Date.now() - Date.parse(entry.last_seen_at ?? entry.updated_at ?? "");
    if (Number.isFinite(elapsed)) {
      const left = Math.ceil(30 - elapsed / 86_400_000);
      parts.push(en ? (left > 0 ? `Recent · ${Math.min(30, left)} days left` : "Recent · expired")
        : (left > 0 ? "近期 · 剩 " + Math.min(30, left) + " 天" : "近期 · 已过期"));
    }
  } else if (entry.key.startsWith("interest_long_")) parts.push(en ? "Ongoing" : "长期");
  if (typeof entry.observation_count === "number" && entry.observation_count > 1) {
    parts.push(en ? `Seen ${entry.observation_count} times` : `命中 ${entry.observation_count} 次`);
  }
  const age = formatCompactAge(entry.last_seen_at, en);
  if (age) parts.push(age);
  return parts.join(" · ");
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

export function ProfileView({
  en = false,
  entries,
  promptBudget,
  loading,
  synthesizing = false,
  canManage,
  workspaces,
  onBackToChat,
  onRefresh,
  onSynthesizeFromKnowledge,
  onReview,
  onBatchReview,
  onCopyAgentBrief,
  onDeleteEntry,
  onUpdateEntry,
  onRestoreEntry,
  onCleanupLegacyEntries,
  reviewingId,
  onAddEntry,
  exportScope,
  onExportScopeChange,
  includeDrafts,
  onIncludeDraftsChange,
  onExport,
  onCloseExportPreview,
  exportPreview,
  exporting,
}: ProfileSectionProps) {
  const text = (zh: string, english: string) => en ? english : zh;
  const [activeTab, setActiveTab] = useState<"active" | "draft">("active");
  const selectedScope = exportScope || "all";
  const categoryLabel = (category: string) => {
    const spec = CATEGORY_MAP.get(category);
    return spec ? (en ? spec.en : spec.label) : category;
  };
  const sourceLabel = (entry: ProfileEntry) => profileSourceLabel(entry, en);
  const entrySource = (entry: ProfileEntry) => isManualEntry(entry)
    ? text("手动", "Manual")
    : sourceLabel(entry) || (isProfileObservation(entry) ? text("线索", "Context") : text("自动归纳", "Learned"));
  const [searchQuery, setSearchQuery] = useState("");
  const [ignoredOpen, setIgnoredOpen] = useState(false);

  // 头部弹出菜单：归纳 / 导出
  const [openMenu, setOpenMenu] = useState<null | "sync" | "export">(null);
  const [briefCopied, setBriefCopied] = useState(false);
  const [previewCopied, setPreviewCopied] = useState(false);
  const headerMenusRef = useRef<HTMLDivElement | null>(null);

  // 展开查看依据的条目集合
  const [expandedEvidenceIds, setExpandedEvidenceIds] = useState<Set<string>>(() => new Set());

  // 新增偏好面板
  const [composerMode, setComposerMode] = useState<"auto" | "open" | "closed">("auto");
  const [form, setForm] = useState(EMPTY_PREFERENCE);
  const [exampleSelected, setExampleSelected] = useState(false);
  const [scopePicked, setScopePicked] = useState(false);
  const composerRef = useRef<HTMLElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const pendingSave = useRef(false);
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [formError, setFormError] = useState("");

  // 原地编辑状态
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editCategory, setEditCategory] = useState<UserProfileCategory>("communication");
  const [editScope, setEditScope] = useState<string>("global");
  const [editLabel, setEditLabel] = useState("");
  const [editValue, setEditValue] = useState("");
  const [editAliasFrom, setEditAliasFrom] = useState("");
  const [editAliasTo, setEditAliasTo] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState("");

  useEffect(() => {
    if (!openMenu) return;
    const onDocClick = (event: MouseEvent) => {
      if (headerMenusRef.current && !headerMenusRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [openMenu]);

  // 统计与作用域选项（隐藏技术后缀）
  const { activeEntries, draftEntries, rejectedEntries, legacyNoiseIds, scopeCounts } =
    useMemo(() => {
      const active: ProfileEntry[] = [];
      const draft: ProfileEntry[] = [];
      const rejected: ProfileEntry[] = [];
      const noise: string[] = [];
      const counts = new Map<string, number>();

      for (const entry of entries) {
        if (isLegacyNoiseEntry(entry)) noise.push(entry.entry_id);
        if (entry.status === "active") {
          active.push(entry);
          counts.set(entry.scope, (counts.get(entry.scope) ?? 0) + 1);
        } else if (entry.status === "draft") {
          draft.push(entry);
          counts.set(entry.scope, (counts.get(entry.scope) ?? 0) + 1);
        } else {
          rejected.push(entry);
        }
      }
      return {
        activeEntries: active,
        draftEntries: draft,
        rejectedEntries: rejected,
        legacyNoiseIds: noise,
        scopeCounts: counts,
      };
    }, [entries]);

  const manualActiveCount = useMemo(
    () => activeEntries.filter((e) => isManualEntry(e)).length,
    [activeEntries],
  );
  const observationCount = activeEntries.filter(isProfileObservation).length;
  const preferenceCount = activeEntries.length - observationCount;

  const scopeOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: Array<{ value: string; label: string }> = [];
    for (const d of SCENARIO_DOMAINS) {
      seen.add(d.scope);
      options.push({ value: d.scope, label: en ? d.en : d.label });
    }
    for (const ws of workspaces) {
      const vis = ws.visibility;
      if (!vis || vis.startsWith("blog-public") || ws.id.startsWith("ws_blog") || seen.has(vis)) {
        continue;
      }
      seen.add(vis);
      options.push({ value: vis, label: `${en ? "Workspace" : "工作区"} · ${ws.name}` });
    }
    for (const entry of entries) {
      if (!seen.has(entry.scope) && !entry.scope.startsWith("blog-public")) {
        seen.add(entry.scope);
        const label = entry.scope.replace(/^domain:/, "").replace(/^ws:/, en ? "Workspace · " : "工作区 · ");
        options.push({ value: entry.scope, label });
      }
    }
    return options;
  }, [workspaces, entries, en]);
  const scopeLabel = (scope: string) => scopeOptions.find(option => option.value === scope)?.label ?? scope;

  // 按场景 + 搜索过滤
  const matchesFilter = (entry: ProfileEntry): boolean => {
    if (selectedScope !== "all") {
      if (selectedScope.startsWith("domain:") && isTopicSpecificGlobal(entry) && !isProfileObservation(entry)) return false;
      if (selectedScope === "global") {
        if (entry.scope !== "global") return false;
      } else if (entry.scope !== selectedScope && entry.scope !== "global") {
        return false;
      }
    }
    const q = searchQuery.trim().toLowerCase();
    if (q.length > 0) {
      const haystack = [
        sourceLabel(entry),
        profileDisplayText(entry),
        entry.value,
        entry.label ?? "",
        entry.key,
        entry.meta?.alias_from ?? "",
        entry.meta?.alias_to ?? "",
        categoryLabel(entry.category),
        scopeLabel(entry.scope),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  };

  const filteredActive = useMemo(
    () => activeEntries.filter(matchesFilter),
    [activeEntries, selectedScope, searchQuery, scopeOptions],
  );
  const filteredDrafts = useMemo(
    () =>
      draftEntries
        .filter(matchesFilter)
        .sort((a, b) => (b.observation_count ?? 1) - (a.observation_count ?? 1)),
    [draftEntries, selectedScope, searchQuery, scopeOptions],
  );

  // 按 7 大类优先级分组（组内：置顶优先 -> 手动设定优先 -> 最近更新）
  const groupedActive = useMemo(() => {
    const map = new Map<string, ProfileEntry[]>();
    const observations: ProfileEntry[] = [];
    for (const entry of filteredActive) {
      if (isProfileObservation(entry)) {
        observations.push(entry);
        continue;
      }
      const cat = CATEGORY_MAP.has(entry.category) ? entry.category : "communication";
      const list = map.get(cat) ?? [];
      list.push(entry);
      map.set(cat, list);
    }
    const sections: Array<{ spec: CategorySpec | null; items: ProfileEntry[] }> = [];
    for (const spec of CATEGORIES) {
      const items = map.get(spec.id);
      if (!items || items.length === 0) continue;
      items.sort((a, b) => {
        const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
        if (pinDiff !== 0) return pinDiff;
        const manDiff = (isManualEntry(b) ? 1 : 0) - (isManualEntry(a) ? 1 : 0);
        if (manDiff !== 0) return manDiff;
        return (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
      });
      sections.push({ spec, items });
    }
    if (observations.length) sections.push({ spec: null, items: observations });
    return sections;
  }, [filteredActive]);

  const handleScopeSelect = (nextScope: string): void => {
    onCloseExportPreview?.();
    setBriefCopied(false);
    onExportScopeChange(nextScope === "all" ? "" : nextScope);
  };

  const defaultScope = selectedScope === "all" ? "global" : selectedScope;
  const formScope = form.scope || defaultScope;
  const hasText = form.category === "terminology"
    ? Boolean(form.aliasFrom || form.aliasTo)
    : Boolean(form.value || form.label);
  const showFirstTip = activeTab === "active" && composerMode === "auto" &&
    manualActiveCount === 0 && !loading && !searchQuery && !exportPreview;
  const composerOpen = (activeTab === "active" && composerMode === "open") ||
    (showFirstTip && activeEntries.length === 0);
  const focusComposer = () => {
    window.requestAnimationFrame(() => {
      composerRef.current?.scrollIntoView({ block: "nearest" });
      composerRef.current?.querySelector<HTMLElement>("textarea, .prof-alias-inputs input")?.focus();
    });
  };
  const openComposerForCategory = (category?: UserProfileCategory) => {
    onCloseExportPreview?.();
    setFormError("");
    if (!hasText && category) setForm(current => ({ ...current, category }));
    setComposerMode("open");
    setActiveTab("active");
    focusComposer();
  };
  const changeForm = (patch: Partial<PreferenceForm>) => {
    setComposerMode("open");
    setForm(current => ({ ...current, scope: formScope, ...patch }));
    setFormError("");
    if ("value" in patch || "aliasFrom" in patch || "aliasTo" in patch || "label" in patch) {
      setExampleSelected(false);
    }
  };
  const applyPreset = (preset: PresetTemplate) => {
    if (hasText && !exampleSelected) return;
    changeForm({
      category: preset.category,
      scope: scopePicked ? formScope : (selectedScope === "all" && preset.scope) || defaultScope,
      ...(preset.category === "terminology"
        ? { aliasFrom: preset.aliasFrom ?? "", aliasTo: preset.aliasTo ?? "" }
        : { value: preset.value }),
    });
    setExampleSelected(true);
    focusComposer();
  };
  const closeComposer = () => {
    setComposerMode("closed");
    setForm(EMPTY_PREFERENCE);
    setExampleSelected(false);
    setScopePicked(false);
    setFormError("");
    addButtonRef.current?.focus({ preventScroll: true });
  };
  const showEntry = (entry: ProfileEntry) => {
    if (entry.status === "rejected") setIgnoredOpen(true);
    setActiveTab(entry.status === "draft" ? "draft" : "active");
    setSearchQuery("");
    if (selectedScope !== "all" && selectedScope !== entry.scope) handleScopeSelect(entry.scope);
    setComposerMode("closed");
    window.requestAnimationFrame(() => {
      document.getElementById(`profile-entry-${entry.entry_id}`)?.focus();
    });
  };
  const payload = useMemo(() => manualPreference({ ...form, scope: formScope }, en), [form, formScope, en]);
  const duplicate = useMemo(() => payload && matchingPreference(entries, payload), [entries, payload]);
  const canSave = canManage && !!payload && !duplicate && !formSubmitting && !loading &&
    scopeOptions.some(option => option.value === formScope);
  const handleSubmitAdd = async (): Promise<void> => {
    if (!canSave || !payload || pendingSave.current) return;
    pendingSave.current = true;
    setFormError("");
    setFormSubmitting(true);
    try {
      await onAddEntry({ ...payload, key: newManualKey() });
      setSearchQuery("");
      if (selectedScope !== "all" && formScope !== selectedScope) handleScopeSelect(formScope);
      else onCloseExportPreview?.();
      closeComposer();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === "INVALID_STATE") {
        setFormError(text("画像刚刚更新过，已有相同的偏好。你的输入已保留，请核对已有内容。",
          "A matching preference was just added. Your input is still here. Check the existing entry."));
        onRefresh();
      } else {
        setFormError(messageOf(error, en ? "Could not save preference" : "保存偏好失败"));
      }
    } finally {
      pendingSave.current = false;
      setFormSubmitting(false);
    }
  };

  const startEditing = (entry: ProfileEntry): void => {
    const cat = (
      CATEGORY_MAP.has(entry.category) ? entry.category : "communication"
    ) as UserProfileCategory;
    setEditingId(entry.entry_id);
    setEditCategory(cat);
    setEditScope(entry.scope || "global");
    setEditLabel(entry.label ?? "");
    setEditValue(entry.value);
    const pair = parseTerminologyPair(entry);
    setEditAliasFrom(pair?.from ?? "");
    setEditAliasTo(pair?.to ?? "");
    setEditError("");
  };

  const cancelEditing = (): void => {
    setEditingId(null);
    setEditError("");
  };

  const saveEdit = async (entry: ProfileEntry, alsoConfirmDraft = false): Promise<void> => {
    if (!onUpdateEntry) return;
    setEditError("");
    let patch: ProfileEntryPatch;

    if (editCategory === "terminology") {
      const from = editAliasFrom.trim();
      const to = editAliasTo.trim();
      if (!from || !to) {
        setEditError("简称与全称不能为空。");
        return;
      }
      patch = {
        scope: editScope,
        category: "terminology",
        label: `${from} → ${to}`,
        value: `${from} 指 ${to}`,
        meta: { alias_from: from, alias_to: to },
      };
    } else {
      const val = editValue.trim();
      if (!val) {
        setEditError("偏好描述不能为空。");
        return;
      }
      patch = {
        scope: editScope,
        category: editCategory,
        label: editLabel.trim().length > 0 ? editLabel.trim() : null,
        value: val,
        ...(entry.meta?.alias_from ? { meta: null } : {}),
      };
    }

    setEditSaving(true);
    try {
      await onUpdateEntry(entry.entry_id, patch);
      if (alsoConfirmDraft && entry.status === "draft") {
        onReview(entry.entry_id, "confirm");
      }
      setEditingId(null);
    } catch (error) {
      setEditError(messageOf(error, "更新失败"));
    } finally {
      setEditSaving(false);
    }
  };

  const toggleEvidence = (entryId: string): void => {
    setExpandedEvidenceIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  };

  const handleQuickCopyBrief = async (): Promise<void> => {
    if (!onCopyAgentBrief) return;
    const targetScope = selectedScope === "all" ? exportScope : selectedScope;
    const ok = await onCopyAgentBrief(targetScope);
    if (ok) {
      setBriefCopied(true);
      window.setTimeout(() => setBriefCopied(false), 1800);
    }
  };

  const copyPreviewText = async (): Promise<void> => {
    if (!exportPreview) return;
    try {
      await navigator.clipboard.writeText(exportPreview.text);
      setPreviewCopied(true);
      window.setTimeout(() => setPreviewCopied(false), 1600);
    } catch {
      setPreviewCopied(false);
    }
  };

  const examples = useMemo(() => preferenceExamples(en).filter(p =>
    form.category === "communication" ? p.starter || p.category === "communication" : p.category === form.category
  ), [form.category, en]);

  const showSearch = activeEntries.length + draftEntries.length >= 6 || searchQuery.length > 0;
  const isBusyEntry = (id: string) => reviewingId === id || reviewingId === "__batch__";

  const renderInlineEditor = (entry: ProfileEntry, isDraft: boolean) => (
    <div className="prof-inline-editor">
      <div className="prof-edit-row">
        <select
          className="select-input prof-compact-select"
          aria-label={en ? "Category" : "选择偏好分类"}
          value={editCategory}
          onChange={(e) => setEditCategory(e.target.value as UserProfileCategory)}
        >
          {CATEGORIES.map((c) => (
            <option key={c.id} value={c.id}>
              {categoryLabel(c.id)}
            </option>
          ))}
        </select>
        <select
          className="select-input prof-compact-select"
          aria-label={en ? "Applies to" : "选择生效场景"}
          value={editScope}
          onChange={(e) => setEditScope(e.target.value)}
        >
          {scopeOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>

      {editCategory === "terminology" ? (
        <div className="prof-alias-inputs">
          <input
            type="text"
            className="text-input"
            value={editAliasFrom}
            placeholder={text("简称，如 DSH", "Alias, e.g. DSH")}
            maxLength={40}
            onChange={(e) => setEditAliasFrom(e.target.value)}
          />
          <span className="prof-alias-arrow" aria-hidden="true">
            →
          </span>
          <input
            type="text"
            className="text-input"
            value={editAliasTo}
            placeholder={text("全称或含义，如 DeepSeekHarness", "Meaning, e.g. DeepSeekHarness")}
            maxLength={120}
            onChange={(e) => setEditAliasTo(e.target.value)}
          />
        </div>
      ) : (
        <>
          <input
            type="text"
            className="text-input"
            value={editLabel}
            placeholder={text("简短标题（可选）", "Optional title")}
            maxLength={60}
            onChange={(e) => setEditLabel(e.target.value)}
          />
          <textarea
            className="text-input prof-textarea"
            rows={2}
            maxLength={600}
            value={editValue}
            onChange={(e) => setEditValue(e.target.value)}
          />
        </>
      )}

      {editError ? <p className="answer-error prof-inline-err">{editError}</p> : null}

      <div className="prof-edit-actions">
        <button
          type="button"
          className="primary-btn prof-btn-sm"
          disabled={editSaving}
          onClick={() => void saveEdit(entry, isDraft)}
        >
          {editSaving ? text("保存中…", "Saving…") : isDraft ? text("保存并采纳", "Save and accept") : text("保存修改", "Save changes")}
        </button>
        <button
          type="button"
          className="ghost-btn prof-btn-sm"
          disabled={editSaving}
          onClick={cancelEditing}
        >
          {text("取消", "Cancel")}
        </button>
      </div>
    </div>
  );

  return (
    <div className="v2-subview">
      {/* 顶部统一单行舞台头（消除嵌套双栏头，600px 窄中栏下零截断） */}
      <div className="v2-stage-header prof-stage-header">
        <div className="v2-stage-header-left prof-stage-left">
          <span className="v2-stage-title">{en ? "Profile" : "用户画像"}</span>
          <span
            className="v2-scope-pill prof-privacy-pill"
            title={
              activeEntries.length > 0
                ? text(`个人偏好 ${preferenceCount} 条 · 线索 ${observationCount} 条`, `${preferenceCount} preferences · ${observationCount} context entries`)
                : text("仅自己可见", "Private")
            }
          >
            <ShieldIcon width={12} height={12} />
            <span>{en ? "Private" : "仅自己可见"}</span>
          </span>
        </div>

        <div className="v2-stage-header-actions prof-stage-actions" ref={headerMenusRef}>
          {canManage ? (
            <>
              <button
                type="button"
                className="primary-btn prof-btn-sm prof-add-cta"
                ref={addButtonRef}
                aria-expanded={composerOpen}
                onClick={() => openComposerForCategory()}
              >
                <PlusIcon width={14} height={14} />
                <span>{en ? "Add preference" : "添加偏好"}</span>
              </button>

              {onSynthesizeFromKnowledge ? (
                <div className="v2-pop-wrap">
                  <div className="prof-split-group">
                    <button
                      type="button"
                      className="ghost-btn prof-btn-sm prof-split-main"
                      disabled={synthesizing || loading}
                      onClick={() => onSynthesizeFromKnowledge("programmatic")}
                      title={text("0 模型调用增量归纳目录与近期对话", "Learn locally from folders and recent conversations")}
                    >
                      <RefreshIcon width={13} height={13} />
                      <span>{synthesizing ? (en ? "Updating…" : "归纳中…") : (en ? "Update profile" : "更新画像")}</span>
                    </button>
                    <button
                      type="button"
                      className="ghost-btn prof-btn-sm prof-split-caret"
                      aria-haspopup="menu"
                      aria-expanded={openMenu === "sync"}
                      aria-label={text("更多归纳选项", "More update options")}
                      disabled={synthesizing || loading}
                      onClick={() => setOpenMenu(openMenu === "sync" ? null : "sync")}
                    >
                      <ChevronDownIcon width={12} height={12} />
                    </button>
                  </div>
                  {openMenu === "sync" ? (
                    <div className="prof-menu" role="menu" aria-label={text("画像归纳方式", "Update profile")}>
                      <button
                        type="button"
                        role="menuitem"
                        className="prof-menu-item"
                        onClick={() => {
                          setOpenMenu(null);
                          onSynthesizeFromKnowledge("programmatic");
                        }}
                      >
                        <span className="prof-menu-title">{text("本地归纳", "Learn locally")}</span>
                        <span className="prof-menu-desc">{text("分析目录和对话，不调用模型", "Analyze folders and chats without calling a model")}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="prof-menu-item"
                        onClick={() => {
                          setOpenMenu(null);
                          onSynthesizeFromKnowledge("hybrid");
                        }}
                      >
                        <span className="prof-menu-title">{text("模型归纳", "Learn with a model")}</span>
                        <span className="prof-menu-desc">{text("将近期用户发言交给模型，补充有原话依据的偏好", "Send recent messages to the model to find preferences supported by your own words")}</span>
                      </button>
                      <div className="prof-menu-sep" />
                      <button
                        type="button"
                        role="menuitem"
                        className="prof-menu-item"
                        onClick={() => {
                          setOpenMenu(null);
                          onRefresh();
                        }}
                      >
                        <span className="prof-menu-title">{text("仅重新加载列表", "Reload list")}</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="v2-pop-wrap">
                <div className="prof-split-group">
                  <button
                    type="button"
                    className="ghost-btn prof-btn-sm prof-split-main"
                    disabled={exporting || loading}
                    onClick={() => void handleQuickCopyBrief()}
                    title={text("复制当前范围的画像简报", "Copy the profile brief for this scope")}
                  >
                    {briefCopied ? (
                      <CheckIcon width={13} height={13} />
                    ) : (
                      <CopyIcon width={13} height={13} />
                    )}
                    <span>{briefCopied ? text("已复制", "Copied") : text("导出 / 复制", "Export / Copy")}</span>
                  </button>
                  <button
                    type="button"
                    className="ghost-btn prof-btn-sm prof-split-caret"
                    aria-haspopup="menu"
                    aria-expanded={openMenu === "export"}
                    aria-label={text("更多导出与预览选项", "More export options")}
                    disabled={exporting || loading}
                    onClick={() => setOpenMenu(openMenu === "export" ? null : "export")}
                  >
                    <ChevronDownIcon width={12} height={12} />
                  </button>
                </div>
                {openMenu === "export" ? (
                  <div className="prof-menu prof-menu-wide" role="menu" aria-label={text("预览与导出画像", "Preview and export")}>
                    {onCopyAgentBrief ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="prof-menu-item"
                        onClick={() => {
                          setOpenMenu(null);
                          void handleQuickCopyBrief();
                        }}
                      >
                        <span className="prof-menu-title">{text("复制 Markdown", "Copy Markdown")}</span>
                        <span className="prof-menu-desc">{text("直接粘贴给 Claude / Cursor / Codex 等外部 Agent", "Paste into Claude, Cursor, Codex or another agent")}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      role="menuitem"
                      className="prof-menu-item"
                      onClick={() => {
                        setOpenMenu(null);
                        onExport("markdown", "preview");
                      }}
                    >
                      <span className="prof-menu-title">{text("预览 Markdown", "Preview Markdown")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="prof-menu-item"
                      onClick={() => {
                        setOpenMenu(null);
                        onExport("json", "preview");
                      }}
                    >
                      <span className="prof-menu-title">{text("预览 JSON", "Preview JSON")}</span>
                    </button>
                    <div className="prof-menu-sep" />
                    <button
                      type="button"
                      role="menuitem"
                      className="prof-menu-item"
                      onClick={() => {
                        setOpenMenu(null);
                        onExport("markdown", "download");
                      }}
                    >
                      <span className="prof-menu-title">{text("下载 Markdown（.md）", "Download Markdown (.md)")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="prof-menu-item"
                      onClick={() => {
                        setOpenMenu(null);
                        onExport("json", "download");
                      }}
                    >
                      <span className="prof-menu-title">{text("下载 JSON（.json）", "Download JSON (.json)")}</span>
                    </button>
                    <div className="prof-menu-sep" />
                    <label className="prof-menu-check">
                      <input
                        type="checkbox"
                        checked={includeDrafts}
                        onChange={(e) => {
                          onCloseExportPreview?.();
                          onIncludeDraftsChange(e.target.checked);
                        }}
                      />
                      <span>{text("JSON 包含待审建议", "Include suggestions in JSON")}</span>
                    </label>
                  </div>
                ) : null}
              </div>
            </>
          ) : null}

          {onBackToChat ? (
            <button type="button" className="v2-ghost-pill" onClick={onBackToChat}>
              {text("返回对话", "Back to chat")}
            </button>
          ) : null}
        </div>
      </div>

      {/* 主体滚动舞台 */}
      <div className="v2-page-scroll">
        <div className="v2-page-inner prof-inner">
          {!canManage ? (
            <p className="muted-small">{text("需要主人身份才能查看或管理个人画像。", "Sign in as owner to view and manage preferences.")}</p>
          ) : (
            <>
              {/* 单行精简控制条：双视图切换 + 注入预算 + 场景筛选 + 搜索 */}
              <div className="prof-bar">
                <div className="prof-bar-left">
                  <div className="prof-tabs" role="tablist" aria-label={text("画像视图切换", "Profile views")}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "active"}
                      className={activeTab === "active" ? "prof-tab active" : "prof-tab"}
                      onClick={() => setActiveTab("active")}
                    >
                      <span>{en ? "My profile" : "我的画像"}</span>
                      <span className="prof-tab-count">{activeEntries.length}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "draft"}
                      className={
                        activeTab === "draft"
                          ? "prof-tab active"
                          : draftEntries.length > 0
                            ? "prof-tab has-pending"
                            : "prof-tab"
                      }
                      onClick={() => setActiveTab("draft")}
                    >
                      {draftEntries.length > 0 ? <span className="prof-tab-dot" /> : null}
                      <span>{en ? "Review" : "待审建议"}</span>
                      <span className="prof-tab-count">{draftEntries.length}</span>
                    </button>
                  </div>

                  {promptBudget && promptBudget.budget_chars > 0 ? (
                    <span
                      className="prof-budget-pill"
                      title={text(`当前范围有 ${promptBudget.injected_count} 条偏好可用，实际发送内容按任务筛选`,
                        `${promptBudget.injected_count} preferences available. Each task uses relevant preferences only.`)}
                    >
                      {text("预计", "Est.")} {promptBudget.used_chars} / {promptBudget.budget_chars} {text("字", "chars")}
                    </span>
                  ) : activeEntries.length > 0 ? (
                    <span className="prof-budget-pill">
                      {text("手动", "Manual")} {manualActiveCount} · {text("归纳", "Learned")} {preferenceCount - manualActiveCount} · {text("线索", "Context")} {observationCount}
                    </span>
                  ) : null}
                </div>

                <div className="prof-bar-right">
                  <select
                    className="select-input prof-scope-select"
                    aria-label={en ? "Filter by scope" : "按场景筛选画像"}
                    value={selectedScope}
                    onChange={(e) => handleScopeSelect(e.target.value)}
                  >
                    <option value="all">{en ? "All scopes" : "全部场景"}</option>
                    {scopeOptions.map((opt) => {
                      const count = scopeCounts.get(opt.value) ?? 0;
                      return (
                        <option key={opt.value} value={opt.value}>
                          {count > 0 ? `${opt.label} (${count})` : opt.label}
                        </option>
                      );
                    })}
                  </select>

                  {showSearch ? (
                    <div className="prof-search-wrap">
                      <SearchIcon width={13} height={13} className="prof-search-icon" />
                      <input
                        type="search"
                        className="text-input prof-search-input"
                        placeholder={en ? "Search preferences…" : "搜索术语或偏好…"}
                        aria-label={en ? "Search preferences" : "搜索偏好"}
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                      />
                    </div>
                  ) : null}
                </div>
              </div>

              {/* 轻量待审提示条（仅在生效视图且有待审时显示一行，零压迫感） */}
              {activeTab === "active" && draftEntries.length > 0 && composerMode !== "open" ? (
                <div className="prof-pending-strip">
                  <span className="prof-pending-text">
                    {en ? `Suggestions to review · ${draftEntries.length}` : <>有 <strong>{draftEntries.length}</strong> 条建议待确认</>}
                  </span>
                  <div className="prof-pending-actions">
                    <button
                      type="button"
                      className="ghost-btn prof-btn-xs"
                      onClick={() => setActiveTab("draft")}
                    >
                      {en ? "Review" : "去审阅"}
                    </button>

                  </div>
                </div>
              ) : null}

              {/* 旧版杂项清理提示（仅检测到异常问句记录时展示） */}
              {legacyNoiseIds.length > 0 && onCleanupLegacyEntries ? (
                <div className="prof-pending-strip warn">
                  <span className="prof-pending-text">
                    检测到 {legacyNoiseIds.length} 条旧版误存的原始提问记录，建议清理
                  </span>
                  <button
                    type="button"
                    className="ghost-btn prof-btn-xs"
                    disabled={reviewingId !== null}
                    onClick={() => onCleanupLegacyEntries(legacyNoiseIds)}
                  >
                    清理（{legacyNoiseIds.length}）
                  </button>
                </div>
              ) : null}

              {/* 导出 / 预览浮层面板（跟随浅深色主题，置于顶部立即可见） */}
              {exportPreview ? (
                <div className="prof-preview-sheet">
                  <div className="prof-preview-head">
                    <span className="prof-preview-title">
                      <EyeIcon width={14} height={14} />
                      <span>
                        {exportPreview.format === "json"
                          ? text("JSON 画像预览", "Profile JSON")
                          : text("发给 Agent 的偏好", "Preferences for your agent")}
                      </span>
                    </span>
                    <div className="prof-preview-actions">
                      <button
                        type="button"
                        className="ghost-btn prof-btn-xs"
                        onClick={() => void copyPreviewText()}
                      >
                        {previewCopied ? (
                          <CheckIcon width={13} height={13} />
                        ) : (
                          <CopyIcon width={13} height={13} />
                        )}
                        <span>{previewCopied ? text("已复制", "Copied") : text("复制", "Copy")}</span>
                      </button>
                      <button
                        type="button"
                        className="ghost-btn prof-btn-xs"
                        onClick={() => onExport(exportPreview.format, "download")}
                      >
                        <DownloadIcon width={13} height={13} />
                        <span>{text("下载", "Download")}</span>
                      </button>
                      {onCloseExportPreview ? (
                        <button
                          type="button"
                          className="v2-icon-btn"
                          aria-label={text("关闭预览", "Close preview")}
                          onClick={onCloseExportPreview}
                        >
                          <CloseIcon width={14} height={14} />
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {exportPreview.format === "markdown" ? (
                    <div className="prof-preview-brief">
                      <Markdown source={exportPreview.text} />
                    </div>
                  ) : (
                    <pre className="prof-preview-code">{exportPreview.text}</pre>
                  )}
                </div>
              ) : null}

              {showFirstTip && !composerOpen && (
                <div className="prof-first-tip">
                  <EditIcon width={14} height={14} />
                  <span>{text("有些习惯总要反复交代？写下来，下次优先用。", "Often repeating yourself? Write down a preference to give it priority.")}</span>
                  <button type="button" className="ghost-btn prof-btn-xs" onClick={() => openComposerForCategory()}>
                    {text("写一条", "Write one")}
                  </button>
                  <button type="button" className="v2-icon-btn" aria-label={text("收起提示", "Dismiss tip")}
                    onClick={() => setComposerMode("closed")}>
                    <CloseIcon width={13} height={13} />
                  </button>
                </div>
              )}
              {composerOpen ? (
                <section className="prof-composer prof-quick" ref={composerRef}
                  aria-label={en ? "Add a preference" : "添加自定义偏好"}
                  onKeyDown={event => {
                    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) ||
                      event.nativeEvent.isComposing || event.repeat ||
                      !(event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    void handleSubmitAdd();
                  }}>
                  <div className="prof-composer-head">
                    <span className="prof-composer-title">
                      {manualActiveCount === 0
                        ? (en ? "What do you often have to repeat?" : "有什么习惯，你总要反复交代？")
                        : (en ? "Write a preference" : "添加手动偏好")}
                    </span>
                    <button type="button" className="v2-icon-btn" disabled={formSubmitting}
                      aria-label={en ? "Cancel adding preference" : "取消添加偏好"} onClick={closeComposer}>
                      <CloseIcon width={14} height={14} />
                    </button>
                  </div>

                  <fieldset className="prof-quick-fields" disabled={formSubmitting}>
                    {form.category === "terminology" ? (
                      <div className="prof-alias-inputs">
                        <input type="text" className="text-input" maxLength={40}
                          placeholder={en ? "Alias, e.g. DSH" : "简称 / 别称（如 DSH）"}
                          aria-label={en ? "Alias" : "简称或别称"} value={form.aliasFrom}
                          onChange={e => changeForm({ aliasFrom: e.target.value })} />
                        <span className="prof-alias-arrow" aria-hidden="true">→</span>
                        <input type="text" className="text-input" maxLength={120}
                          placeholder={en ? "Meaning, e.g. DeepSeekHarness" : "全称 / 含义（如 DeepSeekHarness）"}
                          aria-label={en ? "Meaning" : "全称或含义"} value={form.aliasTo}
                          onChange={e => changeForm({ aliasTo: e.target.value })} />
                      </div>
                    ) : (
                      <textarea className="text-input prof-textarea" rows={2} maxLength={600}
                        aria-label={en ? "Preference" : "偏好描述"}
                        placeholder={en ? CATEGORY_MAP.get(form.category)?.placeholderEn : CATEGORY_MAP.get(form.category)?.placeholder}
                        value={form.value} onChange={e => changeForm({ value: e.target.value })} />
                    )}

                    <div className="prof-presets">
                      {hasText && !exampleSelected ? (
                        <span className="prof-presets-label">
                          {en ? "Include when it applies, what helps and what to avoid." : "说清什么时候用、希望怎么做、要避开什么。"}
                        </span>
                      ) : (
                        <>
                          <span className="prof-presets-label">{en ? "Try an example" : "选个例子改一改"}</span>
                          {examples.map(preset => (
                            <button type="button" key={preset.chipLabel} className="prof-preset-chip"
                              title={preset.value || preset.chipLabel} onClick={() => applyPreset(preset)}>
                              {preset.chipLabel}
                            </button>
                          ))}
                        </>
                      )}
                      {hasText && <button type="button" className="ghost-btn prof-btn-xs prof-quick-clear"
                        onClick={() => {
                          changeForm({ ...EMPTY_PREFERENCE, category: form.category, scope: scopePicked ? formScope : "" });
                          focusComposer();
                        }}>{en ? "Clear" : "清空"}</button>}
                    </div>

                    <div className="prof-composer-foot">
                      <div className="prof-composer-meta">
                        <label>
                          {en ? "Category" : "分类"}
                          <select className="select-input prof-compact-select"
                            aria-label={en ? "Category" : "选择偏好分类"} value={form.category}
                            onChange={e => changeForm({ category: e.target.value as UserProfileCategory })}>
                            {CATEGORIES.map(cat => <option key={cat.id} value={cat.id}>{categoryLabel(cat.id)}</option>)}
                          </select>
                        </label>
                        <label>
                          {en ? "Applies to" : "生效场景"}
                          <select className="select-input prof-compact-select"
                            aria-label={en ? "Applies to" : "生效场景"} value={formScope}
                            onChange={e => {
                              setScopePicked(true);
                              changeForm({ scope: e.target.value });
                            }}>
                            {scopeOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                          </select>
                        </label>
                      </div>
                      <button type="button" className="primary-btn prof-btn-sm" disabled={!canSave}
                        aria-keyshortcuts="Control+Enter Meta+Enter" title="Ctrl / ⌘ + Enter"
                        onClick={() => void handleSubmitAdd()}>
                        {formSubmitting ? (en ? "Saving…" : "保存中…") : (en ? "Save and apply" : "保存并生效")}
                      </button>
                    </div>
                    <details className="prof-quick-options">
                      <summary>{en ? "Title & priority" : "标题和优先级"}</summary>
                      <div className="prof-composer-meta">
                        {form.category !== "terminology" && (
                          <input type="text" className="text-input prof-optional-label" maxLength={60}
                            aria-label={en ? "Optional title" : "简短标题（可选）"}
                            placeholder={en ? "Optional title" : "简短标题（可选）"}
                            value={form.label} onChange={e => changeForm({ label: e.target.value })} />
                        )}
                        <label className="checkbox-row prof-pin-check">
                          <input type="checkbox" checked={form.pinned}
                            onChange={e => changeForm({ pinned: e.target.checked })} />
                          <span>{en ? "Pin for priority" : "置顶，优先使用"}</span>
                        </label>
                      </div>
                    </details>
                  </fieldset>

                  {duplicate ? (
                    <div className="prof-duplicate" role="status">
                      <span>{en ? "A preference with the same content, title or alias already exists in this scope."
                        : "这个场景已有相同的内容、标题或简称。"}</span>
                      <button type="button" className="ghost-btn prof-btn-xs" onClick={() => showEntry(duplicate)}>
                        {duplicate.status === "draft" ? (en ? "Review suggestion" : "查看待审建议")
                          : duplicate.status === "rejected" ? (en ? "View ignored entry" : "查看已忽略记录")
                          : (en ? "View existing preference" : "查看已有偏好")}
                      </button>
                    </div>
                  ) : (
                    <p className="prof-assurance">
                      {en ? "Manual preferences take priority as soon as you save. Automatic updates won't overwrite them."
                        : "手动设定立即生效且优先于系统归纳，刷新扫描不会覆盖。"}
                    </p>
                  )}
                  {formError && !duplicate && <p className="answer-error prof-inline-err" role="alert">{formError}</p>}
                </section>
              ) : null}

              {/* 视图 A：我的画像（按 7 类清晰分组） */}
              {activeTab === "active" ? (
                groupedActive.length === 0 ? (
                  activeEntries.length === 0 ? (
                    !composerOpen && <div className="prof-empty">
                      <p className="prof-empty-title">
                        {loading ? (en ? "Loading preferences…" : "正在同步画像…") :
                          (en ? "No preferences yet. Choose Add preference to write your first one." : "还没有生效偏好。点「添加偏好」写下第一条。")}
                      </p>
                      {!loading && onSynthesizeFromKnowledge && (
                        <button type="button" className="ghost-btn prof-btn-sm" disabled={synthesizing}
                          onClick={() => onSynthesizeFromKnowledge("programmatic")}>
                          {en ? "Find suggestions from my library" : "从知识库归纳建议"}
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="prof-empty-filtered">
                      <span className="muted-small">{text("当前筛选条件下暂无生效条目。", "No preferences match this filter.")}</span>
                      <button
                        type="button"
                        className="ghost-btn prof-btn-xs"
                        onClick={() => {
                          handleScopeSelect("all");
                          setSearchQuery("");
                        }}
                      >
                        {text("重置筛选", "Reset filters")}
                      </button>
                    </div>
                  )
                ) : (
                  <div className="prof-sections">
                    {groupedActive.map(({ spec, items }) => {
                      const isTermSection = spec?.id === "terminology";
                      return (
                        <section key={spec?.id ?? "observations"} className="prof-cat-section">
                          <div className="prof-cat-head">
                            <div className="prof-cat-head-left">
                              <h4 className="prof-cat-title">{spec ? categoryLabel(spec.id) : (en ? "Context from documents and chats" : "资料与对话线索")}</h4>
                              <span className="prof-cat-count">{items.length}</span>
                            </div>
                            {spec ? (
                              <button
                                type="button"
                                className="prof-cat-add"
                                onClick={() => openComposerForCategory(spec.id)}
                                title={en ? `Add to ${spec.en}` : `添加一条「${spec.label}」`}
                              >
                                <PlusIcon width={12} height={12} />
                                <span>{en ? "Add" : "添加"}</span>
                              </button>
                            ) : null}
                          </div>
                          {!spec ? (
                            <p className="prof-observation-note">
                              {text("这些线索不随任务发送。想让 Agent 沿用某条做法，可以编辑后转为手动偏好，或直接置顶。", "These notes stay out of task prompts. Edit and mark a note as manual or pin it to share it with an agent.")}
                            </p>
                          ) : null}

                          {isTermSection ? (
                            <div className="prof-term-grid">
                              {items.map((entry) => {
                                const manual = isManualEntry(entry);
                                const pair = parseTerminologyPair(entry);
                                const editing = editingId === entry.entry_id;
                                const signal = formatLearningSignal(entry, en);
                                return (
                                  <article
                                    key={entry.entry_id}
                                    id={`profile-entry-${entry.entry_id}`} tabIndex={-1}
                                    className={
                                      manual || entry.pinned
                                        ? "prof-term-card is-manual"
                                        : "prof-term-card is-inferred"
                                    }
                                  >
                                    {editing ? (
                                      renderInlineEditor(entry, false)
                                    ) : (
                                      <>
                                        <div className="prof-term-main">
                                          {pair ? (
                                            <div className="prof-term-pair">
                                              <code className="prof-term-from">{pair.from}</code>
                                              <span className="prof-alias-arrow" aria-hidden="true">
                                                →
                                              </span>
                                              <span className="prof-term-to">{pair.to}</span>
                                            </div>
                                          ) : (
                                            <span className="prof-term-to">{entry.value}</span>
                                          )}

                                          <div className="prof-card-tools">
                                            {onUpdateEntry ? (
                                              <button
                                                type="button"
                                                className={
                                                  entry.pinned
                                                    ? "v2-icon-btn prof-pin-active"
                                                    : "v2-icon-btn"
                                                }
                                                title={entry.pinned ? text("取消置顶", "Unpin") : text("置顶优先注入", "Pin for priority")}
                                                aria-label={
                                                  entry.pinned ? text("取消置顶", "Unpin") : text("置顶优先注入", "Pin for priority")
                                                }
                                                disabled={isBusyEntry(entry.entry_id)}
                                                onClick={() =>
                                                  void onUpdateEntry(entry.entry_id, {
                                                    pinned: !entry.pinned,
                                                  })
                                                }
                                              >
                                                <PinIcon width={13} height={13} filled={entry.pinned} />
                                              </button>
                                            ) : null}
                                            {onUpdateEntry ? (
                                              <button
                                                type="button"
                                                className="v2-icon-btn"
                                                title={text("编辑术语", "Edit alias")}
                                                aria-label={text("编辑术语", "Edit alias")}
                                                disabled={isBusyEntry(entry.entry_id)}
                                                onClick={() => startEditing(entry)}
                                              >
                                                <EditIcon width={13} height={13} />
                                              </button>
                                            ) : null}
                                            {onDeleteEntry ? (
                                              <button
                                                type="button"
                                                className="v2-icon-btn danger"
                                                title={text("删除", "Delete")}
                                                aria-label={text("删除术语", "Delete alias")}
                                                disabled={isBusyEntry(entry.entry_id)}
                                                onClick={() => onDeleteEntry(entry.entry_id)}
                                              >
                                                <TrashIcon width={13} height={13} />
                                              </button>
                                            ) : null}
                                          </div>
                                        </div>

                                        <div className="prof-term-sub">
                                          <span
                                            className={
                                              manual
                                                ? "prof-chip-badge manual"
                                                : "prof-chip-badge inferred"
                                            }
                                          >
                                            {entrySource(entry)}
                                          </span>
                                          {entry.pinned ? (
                                            <span className="prof-chip-badge manual">{text("置顶", "Pinned")}</span>
                                          ) : null}
                                          {entry.scope !== "global" ? (
                                            <span className="prof-chip-badge scope">
                                              {scopeLabel(entry.scope)}
                                            </span>
                                          ) : null}
                                          {!manual && signal ? (
                                            <span className="prof-signal">{signal}</span>
                                          ) : null}
                                        </div>
                                      </>
                                    )}
                                  </article>
                                );
                              })}
                            </div>
                          ) : (
                            <div className="prof-item-list">
                              {items.map((entry) => {
                                const manual = isManualEntry(entry);
                                const title = entryDisplayTitle(entry);
                                const signal = formatLearningSignal(entry, en);
                                const hasExcerpt = Boolean(entry.evidence?.excerpt?.trim());
                                const excerptOpen = expandedEvidenceIds.has(entry.entry_id);
                                const editing = editingId === entry.entry_id;

                                return (
                                  <article
                                    key={entry.entry_id}
                                    id={`profile-entry-${entry.entry_id}`} tabIndex={-1}
                                    className={
                                      manual || entry.pinned
                                        ? "prof-card is-manual"
                                        : "prof-card is-inferred"
                                    }
                                  >
                                    {editing ? (
                                      renderInlineEditor(entry, false)
                                    ) : (
                                      <>
                                        <div className="prof-card-head">
                                          <div className="prof-card-badges">
                                            <span
                                              className={
                                                manual
                                                  ? "prof-chip-badge manual"
                                                  : "prof-chip-badge inferred"
                                              }
                                              title={
                                                manual
                                                  ? text("手动设定：最高优先级，系统归纳不会覆盖", "Manual preferences take priority over automatic updates")
                                                  : text("根据对话或知识库归纳", "Learned from chats or your library")
                                              }
                                            >
                                              {entrySource(entry)}
                                            </span>
                                            {entry.pinned ? (
                                              <span className="prof-chip-badge manual">{text("置顶", "Pinned")}</span>
                                            ) : null}
                                            {entry.scope !== "global" ? (
                                              <span className="prof-chip-badge scope">
                                                {scopeLabel(entry.scope)}
                                              </span>
                                            ) : null}
                                            {title ? (
                                              <span className="prof-card-title">{title}</span>
                                            ) : null}
                                          </div>

                                          <div className="prof-card-right">
                                            {!manual && signal ? (
                                              <span className="prof-signal">{signal}</span>
                                            ) : null}

                                            <div className="prof-card-tools">
                                              {!manual && onUpdateEntry ? (
                                                <button
                                                  type="button"
                                                  className="prof-promote-btn"
                                                  title={text("转为手动设定（固定并不再被自动覆盖）", "Keep as a manual preference so automatic updates can't overwrite it")}
                                                  disabled={isBusyEntry(entry.entry_id)}
                                                  onClick={() =>
                                                    void onUpdateEntry(entry.entry_id, {
                                                      promote_to_explicit: true,
                                                    })
                                                  }
                                                >
                                                  {text("转为手动保护", "Keep as manual")}
                                                </button>
                                              ) : null}
                                              {onUpdateEntry ? (
                                                <button
                                                  type="button"
                                                  className={
                                                    entry.pinned
                                                      ? "v2-icon-btn prof-pin-active"
                                                      : "v2-icon-btn"
                                                  }
                                                  title={entry.pinned ? text("取消置顶", "Unpin") : text("置顶优先注入", "Pin for priority")}
                                                  aria-label={
                                                    entry.pinned ? text("取消置顶", "Unpin") : text("置顶优先注入", "Pin for priority")
                                                  }
                                                  disabled={isBusyEntry(entry.entry_id)}
                                                  onClick={() =>
                                                    void onUpdateEntry(entry.entry_id, {
                                                      pinned: !entry.pinned,
                                                    })
                                                  }
                                                >
                                                  <PinIcon
                                                    width={13}
                                                    height={13}
                                                    filled={entry.pinned}
                                                  />
                                                </button>
                                              ) : null}
                                              {onUpdateEntry ? (
                                                <button
                                                  type="button"
                                                  className="v2-icon-btn"
                                                  title={text("编辑", "Edit")}
                                                  aria-label={text("编辑偏好", "Edit preference")}
                                                  disabled={isBusyEntry(entry.entry_id)}
                                                  onClick={() => startEditing(entry)}
                                                >
                                                  <EditIcon width={13} height={13} />
                                                </button>
                                              ) : null}
                                              {onDeleteEntry ? (
                                                <button
                                                  type="button"
                                                  className="v2-icon-btn danger"
                                                  title={text("删除", "Delete")}
                                                  aria-label={text("删除偏好", "Delete preference")}
                                                  disabled={isBusyEntry(entry.entry_id)}
                                                  onClick={() => onDeleteEntry(entry.entry_id)}
                                                >
                                                  <TrashIcon width={13} height={13} />
                                                </button>
                                              ) : null}
                                            </div>
                                          </div>
                                        </div>

                                        <p className="prof-card-value">{profileDisplayText(entry)}</p>

                                        {hasExcerpt ? (
                                          <div className="prof-evidence-wrap">
                                            <button
                                              type="button"
                                              className="prof-evidence-toggle"
                                              aria-expanded={excerptOpen}
                                              onClick={() => toggleEvidence(entry.entry_id)}
                                            >
                                              {excerptOpen ? (
                                                <ChevronDownIcon width={12} height={12} />
                                              ) : (
                                                <ChevronRightIcon width={12} height={12} />
                                              )}
                                              <span>{text("依据", "Evidence")}</span>
                                            </button>
                                            {excerptOpen ? (
                                              <p className="prof-evidence-text">
                                                {entry.evidence?.excerpt}
                                              </p>
                                            ) : null}
                                          </div>
                                        ) : null}
                                      </>
                                    )}
                                  </article>
                                );
                              })}
                            </div>
                          )}
                        </section>
                      );
                    })}
                  </div>
                )
              ) : (
                /* 视图 B：待审建议（干净无重复横幅） */
                <div className="prof-draft-view">
                  {filteredDrafts.length > 0 ? (
                    <div className="prof-draft-bar">
                      <span className="muted-small">
                        {text("确认后才会用于后续对话。展开建议可核对来源和依据。", "Review suggestions before using them in future chats. Open Evidence to check the source and context.")}
                      </span>
                      {onBatchReview ? (
                        <div className="prof-draft-batch">
                          <button
                            type="button"
                            className="primary-btn prof-btn-xs"
                            disabled={reviewingId !== null}
                            onClick={() =>
                              onBatchReview(
                                filteredDrafts.map((d) => d.entry_id),
                                "confirm",
                              )
                            }
                          >
                            {text(`全部采纳（${filteredDrafts.length}）`, `Accept all (${filteredDrafts.length})`)}
                          </button>
                          <button
                            type="button"
                            className="ghost-btn prof-btn-xs"
                            disabled={reviewingId !== null}
                            onClick={() =>
                              onBatchReview(
                                filteredDrafts.map((d) => d.entry_id),
                                "reject",
                              )
                            }
                          >
                            {text("全部忽略", "Ignore all")}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {filteredDrafts.length === 0 ? (
                    <div className="prof-empty-filtered">
                      <span className="muted-small">
                        {text("暂无待审建议。系统在对话或目录扫描中发现新偏好时会收纳于此。", "Nothing to review. New suggestions from chats and folders appear here.")}
                      </span>
                    </div>
                  ) : (
                    <div className="prof-item-list">
                      {filteredDrafts.map((entry) => {
                        const title = entryDisplayTitle(entry);
                        const signal = formatLearningSignal(entry, en);
                        const hasExcerpt = Boolean(entry.evidence?.excerpt?.trim());
                        const excerptOpen = expandedEvidenceIds.has(entry.entry_id);
                        const editing = editingId === entry.entry_id;
                        const previous = entry.supersedes_entry_id
                          ? activeEntries.find(item => item.entry_id === entry.supersedes_entry_id) : undefined;
                        const highFreq = (entry.observation_count ?? 1) >= 3;

                        return (
                          <article key={entry.entry_id} id={`profile-entry-${entry.entry_id}`} tabIndex={-1} className="prof-card is-draft">
                            {editing ? (
                              renderInlineEditor(entry, true)
                            ) : (
                              <>
                                <div className="prof-card-head">
                                  <div className="prof-card-badges">
                                    {sourceLabel(entry) && <span className="prof-chip-badge scope">{sourceLabel(entry)}</span>}
                                    <span className="prof-chip-badge cat">
                                      {isProfileObservation(entry) ? text("资料线索", "Context") : categoryLabel(entry.category)}
                                    </span>
                                    {entry.scope !== "global" ? (
                                      <span className="prof-chip-badge scope">
                                        {scopeLabel(entry.scope)}
                                      </span>
                                    ) : null}
                                    {entry.supersedes_entry_id ? (
                                      <span
                                        className="prof-chip-badge evolve"
                                        title={text("采纳后将自动替代较早的一条冲突偏好", "Accepting will replace the previous preference")}
                                      >
                                        {text("演化更新", "Replaces an earlier preference")}
                                      </span>
                                    ) : null}
                                    {highFreq ? (
                                      <span className="prof-chip-badge manual">{text("多次出现", "Recurring")}</span>
                                    ) : null}
                                    {title ? (
                                      <span className="prof-card-title">{title}</span>
                                    ) : null}
                                  </div>
                                  {signal ? <span className="prof-signal">{signal}</span> : null}
                                </div>

                                {previous && <p className="prof-evidence-text">{text("原做法", "Previous")} · {profileDisplayText(previous)}</p>}
                                <p className="prof-card-value">{profileDisplayText(entry)}</p>

                                {hasExcerpt ? (
                                  <div className="prof-evidence-wrap">
                                    <button
                                      type="button"
                                      className="prof-evidence-toggle"
                                      aria-expanded={excerptOpen}
                                      onClick={() => toggleEvidence(entry.entry_id)}
                                    >
                                      {excerptOpen ? (
                                        <ChevronDownIcon width={12} height={12} />
                                      ) : (
                                        <ChevronRightIcon width={12} height={12} />
                                      )}
                                      <span>{text("依据", "Evidence")}</span>
                                    </button>
                                    {excerptOpen ? (
                                      <p className="prof-evidence-text">
                                        {entry.evidence?.excerpt}
                                      </p>
                                    ) : null}
                                  </div>
                                ) : null}

                                <div className="prof-draft-actions">
                                  <button
                                    type="button"
                                    className="primary-btn prof-btn-xs"
                                    disabled={isBusyEntry(entry.entry_id)}
                                    onClick={() => onReview(entry.entry_id, "confirm")}
                                  >
                                    {text("采纳", "Accept")}
                                  </button>
                                  {onUpdateEntry ? (
                                    <button
                                      type="button"
                                      className="ghost-btn prof-btn-xs"
                                      disabled={isBusyEntry(entry.entry_id)}
                                      onClick={() => startEditing(entry)}
                                    >
                                      {text("编辑并采纳", "Edit and accept")}
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="ghost-btn prof-btn-xs"
                                    title={text("永久忽略，后续扫描与对话不再重复询问", "Ignore this suggestion and stop suggesting it again")}
                                    disabled={isBusyEntry(entry.entry_id)}
                                    onClick={() => onReview(entry.entry_id, "reject")}
                                  >
                                    {text("永久忽略", "Ignore permanently")}
                                  </button>
                                </div>
                              </>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* 底部静默可折叠「已忽略记录」抽屉 */}
              {rejectedEntries.length > 0 ? (
                <section className="prof-ignored-drawer">
                  <button
                    type="button"
                    className="prof-ignored-toggle"
                    aria-expanded={ignoredOpen}
                    onClick={() => setIgnoredOpen((cur) => !cur)}
                  >
                    {ignoredOpen ? (
                      <ChevronDownIcon width={13} height={13} />
                    ) : (
                      <ChevronRightIcon width={13} height={13} />
                    )}
                    <span>{text(`已忽略记录（${rejectedEntries.length} 条 · 不再提示）`, `Ignored suggestions · ${rejectedEntries.length}`)}</span>
                  </button>

                  {ignoredOpen ? (
                    <div className="prof-ignored-list">
                      {rejectedEntries.map((entry) => (
                        <div key={entry.entry_id} id={`profile-entry-${entry.entry_id}`} tabIndex={-1} className="prof-ignored-row">
                          <div className="prof-ignored-main">
                            <span className="prof-chip-badge inferred">
                              {isProfileObservation(entry) ? text("资料线索", "Context") : categoryLabel(entry.category)}
                            </span>
                            {entry.scope !== "global" ? (
                              <span className="prof-chip-badge scope">
                                {scopeLabel(entry.scope)}
                              </span>
                            ) : null}
                            <span className="prof-ignored-text">
                              {entry.label ? `${entry.label} · ` : ""}
                              {entry.value}
                            </span>
                          </div>
                          <div className="prof-ignored-actions">
                            {onRestoreEntry ? (
                              <button
                                type="button"
                                className="ghost-btn prof-btn-xs"
                                disabled={isBusyEntry(entry.entry_id)}
                                onClick={() => void onRestoreEntry(entry.entry_id, "draft")}
                              >
                                {text("恢复", "Restore")}
                              </button>
                            ) : null}
                            {onDeleteEntry ? (
                              <button
                                type="button"
                                className="v2-icon-btn danger"
                                title={text("彻底清除（连同忽略记录一并移除）", "Delete this item and the ignore record")}
                                aria-label={text("彻底清除忽略记录", "Delete ignored item")}
                                disabled={isBusyEntry(entry.entry_id)}
                                onClick={() =>
                                  onDeleteEntry(entry.entry_id, { purgeTombstone: true })
                                }
                              >
                                <TrashIcon width={13} height={13} />
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** 保持向后兼容导出名。 */
export const ProfileSection = ProfileView;
