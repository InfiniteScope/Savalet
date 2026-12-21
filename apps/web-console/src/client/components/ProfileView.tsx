/** Owner-only preference management, suggestion review and contextual observations. */
import { isProfileObservation, matchingPreference, profileDisplayText } from "@savalet/contracts/profile-observation";
import {
  interestDaysLeft, isLegacyQuestion, isManualEntry, matchesProfileFilter, preferenceSource,
  profileTab, REVIEW_LIMIT, selectedEntries, selectedSuggestions, type ProfileTab,
} from "../lib/profile-browser.ts";
import { ApiError } from "../lib/api.ts";
import { manualPreference, newManualKey, type PreferenceForm } from "../lib/manual-profile.ts";
import { ScenarioManager, ScenarioSuggestions, useScenarios } from "./ProfileScenarios.tsx";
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
  BookIcon,
  BookmarkNoteIcon,
  ChatFolderIcon,
  DatabaseIcon,
  PlugIcon,
  BulbIcon,
  CheckIcon,
  ChevronLeftIcon,
  HelpCircleIcon,
  SlidersIcon,
  TargetIcon,
  TerminalDocIcon,
  WorkflowIcon,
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
  reviewSuggestions?: boolean;
  onSuggestionsOpened?: () => void;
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
  exportPreview: { format: "json" | "markdown"; text: string; copyFailed?: boolean } | null;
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
    placeholderEn: "HQ means head office",
    placeholder: "如：周报指每周进度记录",
  },
  {
    id: "domain_context",
    label: "专业语境",
    en: "Background",
    placeholderEn: "I'm new to this field. Explain unfamiliar terms as they come up.",
    placeholder: "如：我刚入门，遇到不常见的术语请顺手解释一下",
  },
  {
    id: "communication",
    label: "回答风格",
    en: "Answer style",
    placeholderEn: "Give me one example when introducing a new idea.",
    placeholder: "比如，讲新概念时先举个生活中的例子。",
  },
  {
    id: "coding_style",
    label: "工程习惯",
    en: "Coding habits",
    placeholderEn: "Include a short runnable example.",
    placeholder: "如：给出一段能直接运行的示例",
  },
  {
    id: "interest",
    label: "关注领域",
    en: "Interests",
    placeholderEn: "I enjoy reading about how cities change.",
    placeholder: "如：我喜欢读关于城市变迁的故事",
  },
  {
    id: "workflow",
    label: "工作流",
    en: "Workflow",
    placeholderEn: "After a meeting, list decisions and follow-up tasks separately.",
    placeholder: "如：整理会议记录时，把决定和待办事项分开写",
  },
  {
    id: "constraint",
    label: "硬性边界",
    en: "Boundaries",
    placeholderEn: "When editing my notes, keep direct quotes unchanged.",
    placeholder: "如：改稿时保留引文原貌",
  },
];

const CATEGORY_ICONS = {
  terminology: BookIcon, domain_context: BulbIcon, communication: SlidersIcon,
  coding_style: TerminalDocIcon, interest: TargetIcon, workflow: WorkflowIcon, constraint: ShieldIcon,
} satisfies Record<UserProfileCategory, typeof BookIcon>;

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
  starter?: boolean;
}

function preferenceExamples(en: boolean): PresetTemplate[] {
  return [
    {
      category: "communication", starter: true,
      chipLabel: en ? "Explaining concepts" : "怎么讲概念",
      value: en ? "When explaining a new concept, start with an everyday example."
        : "讲新概念时，先用生活中的例子讲清楚。",
    },
    {
      category: "domain_context", starter: true,
      chipLabel: en ? "My background" : "我的基础",
      value: en ? "I'm new to the topic. Explain unfamiliar terms as they come up."
        : "我是初学者，遇到不常见的术语请顺手解释一下。",
    },
    {
      category: "constraint", starter: true,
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
      category: "terminology", chipLabel: en ? "HQ → head office" : "周报 → 每周进度记录",
      aliasFrom: en ? "HQ" : "周报", aliasTo: en ? "head office" : "每周进度记录", value: "",
    },
    {
      category: "coding_style",
      chipLabel: en ? "Code examples" : "代码示例",
      value: en ? "Include a runnable example that follows the project's conventions."
        : "给代码示例时，沿用现有项目的写法，让我能直接运行。",
    },
    {
      category: "interest",
      chipLabel: en ? "Research interests" : "最近关注的方向",
      value: en ? "I enjoy reading about the history of cities and how neighborhoods change."
        : "我最近在了解城市历史，尤其想读老街区的变迁故事。",
    },
  ];
}

const LEGACY_KEY_TITLES: Record<string, string> = {
  primary_domains: "资料主题",
  knowledge_domains: "知识库主题",
  recent_focus: "近期重心",
  dialogue_focus: "高频对话主题",
  tech_stack: "代码中的语言与工具",
  modeling_tooling: "建模与科研工具",
  ui_engineering: "前端与可视化栈",
  preferred_languages: "偏好语言",
  preferred_language: "偏好语言",
  coding_conventions: "编码规范",
  code_example_style: "代码示例风格",
  knowledge_workflow: "资料格式",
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
  const label = entry.label?.trim();
  if (label && (isManualEntry(entry) || label !== entry.key || !label.includes("_"))) return label;
  const mapped = Object.hasOwn(LEGACY_KEY_TITLES, entry.key) ? LEGACY_KEY_TITLES[entry.key] : null;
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

function formatCompactAge(iso: string | undefined, en: boolean): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 5) return en ? "Just now" : "刚刚";
  if (diffMin < 60) return en ? diffMin + "m ago" : diffMin + " 分钟前";
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return en ? diffHour + "h ago" : diffHour + " 小时前";
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return en ? diffDay + "d ago" : diffDay + " 天前";
  return Math.floor(diffDay / 30) + (en ? "mo ago" : " 个月前");
}

function formatLearningSignal(entry: ProfileEntry, en: boolean): string {
  const parts: string[] = [];
  const left = interestDaysLeft(entry);
  if (left !== null) {
    parts.push(en ? (left > 0 ? "Recent · " + left + " days left" : "Expired · pin to use")
      : (left > 0 ? "近期 · 剩 " + left + " 天" : "已过期，置顶后可使用"));
  } else if (entry.key.startsWith("interest_long_")) parts.push(en ? "Ongoing" : "长期");
  if (typeof entry.observation_count === "number" && entry.observation_count > 1) {
    parts.push(en ? `Seen ${entry.observation_count} times` : `出现 ${entry.observation_count} 次`);
  }
  const age = formatCompactAge(entry.last_seen_at, en);
  if (age) parts.push(age);
  return parts.join(" · ");
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

function LegacyQuestions({ rows, en, disabled, onCleanup }: {
  rows: readonly ProfileEntry[];
  en: boolean;
  disabled: boolean;
  onCleanup: (ids: string[]) => void;
}) {
  const [selection, setSelection] = useState(new Map<string, ProfileEntry>());
  const [confirming, setConfirming] = useState(false);
  const ids = selectedEntries(rows, selection);
  const reset = () => {
    setConfirming(false);
    setSelection(new Map());
  };
  return (
    <details className="prof-legacy" onToggle={event => { if (!event.currentTarget.open) reset(); }}>
      <summary>{en ? "Check possible questions saved as preferences" : "查看可能误存为偏好的旧提问"} · {rows.length}</summary>
      <p>{en ? "Select only the entries you want to delete." : "只勾选要删除的记录。没有选中的偏好会保留。"}</p>
      {rows.map(entry => (
        <label key={entry.entry_id}>
          <input type="checkbox" disabled={disabled || confirming} checked={ids.includes(entry.entry_id)}
            onChange={event => {
              const next = new Map(selection);
              if (event.target.checked) next.set(entry.entry_id, entry);
              else next.delete(entry.entry_id);
              setSelection(next);
            }} />
          <span>{entry.value}</span>
        </label>
      ))}
      <div className="prof-remove-confirm">
        {confirming && <button type="button" className="ghost-btn prof-btn-xs" onClick={reset}>
          {en ? "Cancel" : "取消"}
        </button>}
        <button type="button" className="danger-btn prof-btn-xs" disabled={disabled || !ids.length}
          onClick={() => {
            if (!confirming) { setConfirming(true); return; }
            if (!disabled && ids.length) onCleanup(ids);
            reset();
          }}>
          {confirming ? (en ? "Confirm deletion" : "确认删除") : (en ? "Remove selected" : "清理所选")} · {ids.length}
        </button>
      </div>
    </details>
  );
}

function RemovePreference({ en, ignored, busy, onConfirm }: {
  en: boolean;
  ignored?: boolean;
  busy: boolean;
  onConfirm: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = () => {
    setConfirming(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  const label = ignored ? (en ? "Delete ignored item" : "彻底清除忽略记录")
    : (en ? "Delete preference" : "删除偏好");
  return confirming ? (
    <div className="prof-remove-confirm" role="group" aria-label={label}
      onKeyDown={event => {
        if (event.key === "Escape") { event.stopPropagation(); cancel(); }
      }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setConfirming(false); }}>
      <button type="button" className="danger-btn prof-btn-xs" disabled={busy}
        onClick={() => { setConfirming(false); onConfirm(); }}>
        {ignored ? (en ? "Delete permanently" : "彻底删除") : (en ? "Confirm delete" : "确认删除")}
      </button>
      <button type="button" autoFocus className="ghost-btn prof-btn-xs" onClick={cancel}>
        {en ? "Cancel" : "取消"}
      </button>
    </div>
  ) : (
    <button type="button" ref={trigger} className="v2-icon-btn danger" disabled={busy} title={label} aria-label={label}
      onClick={() => setConfirming(true)}>
      <TrashIcon width={14} height={14} />
    </button>
  );
}

export function ProfileView({
  en = false,
  reviewSuggestions, onSuggestionsOpened,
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
  const [activeTab, setActiveTab] = useState<ProfileTab>("active");
  const selectedScope = exportScope || "all";
  const categoryLabel = (category: string) => {
    const spec = CATEGORY_MAP.get(category);
    return spec ? (en ? spec.en : spec.label) : category;
  };
  const [searchQuery, setSearchQuery] = useState("");
  const [source, setSource] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [selection, setSelection] = useState(new Map<string, ProfileEntry>());
  const [ignoredOpen, setIgnoredOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [showBudget, setShowBudget] = useState(false);
  const budgetRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const previousEntries = useRef(entries);

  useEffect(() => {
    const previous = previousEntries.current;
    previousEntries.current = entries;
    // Polls can return a new array without changing the data. Keep the preview only if still current.
    if (exportPreview && previous !== entries && JSON.stringify(previous) !== JSON.stringify(entries)) {
      onCloseExportPreview?.();
      setBriefCopied(false);
      setPreviewCopied(false);
    }
  }, [entries, exportPreview, onCloseExportPreview]);

  useEffect(() => {
    if (!showBudget) return;
    const dismiss = (event: PointerEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !budgetRef.current?.contains(event.target as Node)) {
        setShowBudget(false);
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, [showBudget]);

  useEffect(() => {
    if (exportPreview) previewRef.current?.scrollIntoView({ block: "start" });
  }, [exportPreview]);

  // 头部弹出菜单：归纳 / 导出
  const [openMenu, setOpenMenu] = useState<null | "sync" | "export">(null);
  const [briefCopied, setBriefCopied] = useState(false);
  const [previewCopied, setPreviewCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => {
    setCopyFailed(!!exportPreview?.copyFailed);
    setPreviewCopied(false);
  }, [exportPreview]);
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
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);
  const applyChange = async (id: string, patch: ProfileEntryPatch) => {
    setActionError(null);
    try {
      await onUpdateEntry?.(id, patch);
    } catch (error) {
      setActionError({ id, message: messageOf(error, text("偏好更新失败", "Could not update this preference.")) });
    }
  };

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

  const { byTab, sources } = useMemo(() => {
    const byTab: Record<ProfileTab | "ignored", ProfileEntry[]> = { active: [], draft: [], context: [], ignored: [] };
    const sources = new Map<string, string>();
    for (const entry of entries) {
      const tab = profileTab(entry);
      byTab[tab].push(entry);
      if (tab === "ignored") continue;
      const from = preferenceSource(entry, en);
      sources.set(from.key, from.label);
    }
    return { byTab, sources };
  }, [entries, en]);
  const { active: activeEntries, draft: draftEntries, context: observations, ignored: rejectedEntries } = byTab;
  const manualActiveCount = activeEntries.filter(isManualEntry).length;
  const preferenceCount = activeEntries.length;
  const observationCount = observations.length;
  const sourceFilter = sources.has(source) ? source : "";

  const scenes = useScenarios(entries);
  const [sceneTarget, setSceneTarget] = useState<"manage" | "add" | "edit" | null>(null);
  const scopeOptions = useMemo(() => {
    const seen = new Set(["global", ...scenes.suggestions.map(item => item.scope)]);
    const options = [{ value: "global", label: en ? "All tasks" : "全局通用" }];
    for (const scene of scenes.items) {
      seen.add(scene.scope);
      options.push({ value: scene.scope, label: scene.label });
    }
    for (const ws of workspaces) {
      const vis = ws.visibility;
      if (!vis?.startsWith("ws:") || seen.has(vis)) {
        continue;
      }
      seen.add(vis);
      options.push({ value: vis, label: `${en ? "Workspace" : "工作区"} · ${ws.name}` });
    }
    for (const entry of entries) {
      if (!seen.has(entry.scope) && entry.status !== "rejected" && entry.scope.startsWith("domain:")) {
        seen.add(entry.scope);
        const label = /^domain:s_[a-f0-9]{32}$/.test(entry.scope) ? (en ? "Custom scenario" : "自定义场景") : entry.scope.slice(7).replaceAll("_", " ");
        options.push({ value: entry.scope, label });
      }
    }
    return options;
  }, [workspaces, entries, en, scenes.items, scenes.suggestions]);
  const scopeLabel = (scope: string) => scopeOptions.find(option => option.value === scope)?.label ?? (scope.startsWith("domain:") ? text("历史场景", "Previous scenario") : scope);

  const filtering = Boolean(searchQuery.trim() || selectedScope !== "all" || sourceFilter || categoryFilter);
  const showScenarioSuggestions = scenes.suggestions.length > 0 && !filtering && !exportPreview &&
    activeTab !== "context" && !editingId;
  const filtered = useMemo(() => {
    const filters = { scope: selectedScope, source: sourceFilter, category: categoryFilter, search: searchQuery };
    // Global preferences apply everywhere once approved. Pending ones must not
    // join a scenario's review list or its Select all action.
    const rows = byTab[activeTab].filter(entry =>
      (activeTab !== "draft" || selectedScope === "all" || entry.scope === selectedScope) &&
      matchesProfileFilter(entry, filters, { en, category: categoryLabel(entry.category), scope: scopeLabel(entry.scope) }));
    if (activeTab === "draft") rows.sort((a, b) =>
      (b.observation_count ?? 1) - (a.observation_count ?? 1) ||
      (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
    else rows.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) ||
      Number(isManualEntry(b)) - Number(isManualEntry(a)) || (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
    return rows;
  }, [byTab, activeTab, selectedScope, sourceFilter, categoryFilter, searchQuery, scopeOptions, en]);

  const groups = useMemo(() => {
    if (activeTab !== "active") return [];
    const grouped = new Map<string, ProfileEntry[]>();
    for (const entry of filtered) {
      const key = CATEGORY_MAP.has(entry.category) ? entry.category : "communication";
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(entry);
    }
    return CATEGORIES.flatMap(spec => {
      const items = grouped.get(spec.id);
      return items ? [{ spec, items }] : [];
    });
  }, [filtered, activeTab]);

  const legacyQuestions = activeTab === "active"
    ? filtered.filter(entry => isLegacyQuestion(entry) && !collapsed.has(entry.category) && editingId !== entry.entry_id) : [];
  const selectedIds = useMemo(() => selectedSuggestions(filtered, selection), [filtered, selection]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectionFull = selectedIds.length >= REVIEW_LIMIT;
  const batchReview = (action: "confirm" | "reject") => {
    if (!onBatchReview || reviewingId !== null || !selectedIds.length || selectedIds.length > REVIEW_LIMIT) return;
    onBatchReview(selectedIds, action);
    setSelection(new Map());
  };

  const resetBrowsingState = () => {
    setSelection(new Map());
    setCollapsed(new Set());
    scrollRef.current?.scrollTo({ top: 0 });
  };
  const resetSearch = () => {
    setSearchQuery("");
    setCategoryFilter("");
    setSource("");
    resetBrowsingState();
  };
  const pickTab = (tab: ProfileTab) => {
    setActiveTab(tab);
    resetBrowsingState();
    setShowBudget(false);
    onCloseExportPreview?.();
  };

  const handleScopeSelect = (nextScope: string): void => {
    onCloseExportPreview?.();
    setBriefCopied(false);
    resetBrowsingState();
    onExportScopeChange(nextScope === "all" ? "" : nextScope);
  };

  useEffect(() => {
    if (!reviewSuggestions) return;
    resetSearch();
    pickTab("draft");
    if (selectedScope !== "all") onExportScopeChange("");
    onSuggestionsOpened?.();
  }, [reviewSuggestions]);

  const defaultScope = selectedScope === "all" ? "global" : selectedScope;
  const formScope = form.scope || defaultScope;
  const hasText = form.category === "terminology"
    ? Boolean(form.aliasFrom || form.aliasTo)
    : Boolean(form.value || form.label);
  const showFirstTip = activeTab === "active" && composerMode === "auto" &&
    manualActiveCount === 0 && !loading && !filtering && !exportPreview;
  const composerOpen = (activeTab === "active" && composerMode === "open") ||
    (showFirstTip && activeEntries.length === 0);
  const focusComposer = () => {
    window.requestAnimationFrame(() => {
      const field = composerRef.current?.querySelector<HTMLElement>("textarea, .prof-alias-inputs input");
      field?.scrollIntoView({ block: "center" });
      field?.focus({ preventScroll: true });
    });
  };
  const openComposerForCategory = (category?: UserProfileCategory) => {
    onCloseExportPreview?.();
    setFormError("");
    const preferred = category ?? CATEGORY_MAP.get(categoryFilter)?.id;
    if (!hasText && preferred) setForm(current => ({ ...current, category: preferred }));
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
      scope: formScope,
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
    const tab = profileTab(entry);
    setActiveTab(tab === "ignored" ? "draft" : tab);
    resetSearch();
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
      resetSearch();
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
    setActionError(null);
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
        setEditError(text("简称与全称不能为空。", "Enter an alias and its meaning."));
        return;
      }
      patch = {
        scope: editScope,
        category: "terminology",
        label: `${from} → ${to}`,
        value: en ? `${from} means ${to}` : `${from} 指 ${to}`,
        meta: { alias_from: from, alias_to: to },
      };
    } else {
      const val = editValue.trim();
      if (!val) {
        setEditError(text("偏好描述不能为空。", "Enter a preference."));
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
      setEditError(messageOf(error, text("更新失败", "Could not save changes.")));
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
      setCopyFailed(false);
      setPreviewCopied(true);
      window.setTimeout(() => setPreviewCopied(false), 1600);
    } catch {
      setCopyFailed(true);
      setPreviewCopied(false);
    }
  };

  const examples = useMemo(() => preferenceExamples(en).filter(p =>
    form.category === "communication" ? p.starter || p.category === "communication" : p.category === form.category
  ), [form.category, en]);

  const showSearch = activeEntries.length + draftEntries.length + observations.length > 0 || filtering;
  const isBusyEntry = (id: string) => reviewingId === id || reviewingId === "__batch__";
  const tabLabels: [ProfileTab, string][] = [
    ["active", text("已生效", "Active")], ["draft", text("待审建议", "Review")], ["context", text("资料线索", "Context")],
  ];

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
          onChange={(e) => e.target.value === "new" ? setSceneTarget("edit") : setEditScope(e.target.value)}
        >
          {scopeOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
          <option value="new">{text("＋ 新建场景", "＋ New scenario")}</option>
        </select>
      </div>

      {editCategory === "terminology" ? (
        <div className="prof-alias-inputs">
          <input
            type="text"
            className="text-input"
            aria-label={text("简称或别称", "Alias")}
            value={editAliasFrom}
            placeholder={text("简称，如周报", "Alias, e.g. HQ")}
            maxLength={40}
            onChange={(e) => setEditAliasFrom(e.target.value)}
          />
          <span className="prof-alias-arrow" aria-hidden="true">
            →
          </span>
          <input
            type="text"
            className="text-input"
            aria-label={text("全称或含义", "Meaning")}
            value={editAliasTo}
            placeholder={text("全称或含义，如每周进度记录", "Meaning, e.g. head office")}
            maxLength={120}
            onChange={(e) => setEditAliasTo(e.target.value)}
          />
        </div>
      ) : (
        <>
          <input
            type="text"
            className="text-input"
            aria-label={text("简短标题（可选）", "Optional title")}
            value={editLabel}
            placeholder={text("简短标题（可选）", "Optional title")}
            maxLength={60}
            onChange={(e) => setEditLabel(e.target.value)}
          />
          <textarea
            className="text-input prof-textarea"
            rows={2}
            maxLength={600}
            aria-label={text("偏好描述", "Preference")}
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

  const renderEntry = (entry: ProfileEntry) => {
    const id = entry.entry_id;
    const draft = entry.status === "draft";
    const manual = isManualEntry(entry);
    const from = preferenceSource(entry, en);
    const SourceIcon = from.key.startsWith("agent:") ? PlugIcon :
      from.key === "library" ? DatabaseIcon : from.key === "chat" ? ChatFolderIcon : BulbIcon;
    const busy = isBusyEntry(id);
    const expired = interestDaysLeft(entry) === 0;
    const signal = manual && !expired ? "" : formatLearningSignal(entry, en);
    const alias = entry.category === "terminology" ? parseTerminologyPair(entry) : null;
    const title = !alias && entryDisplayTitle(entry);
    const body = profileDisplayText(entry);
    const previous = draft && entry.supersedes_entry_id
      ? activeEntries.find(item => item.entry_id === entry.supersedes_entry_id) : undefined;
    const excerpt = entry.evidence?.excerpt?.trim();
    const showEvidence = excerpt && !(entry.evidence?.source_session_id === "manual_webui" && excerpt === entry.value.trim());
    const expanded = expandedEvidenceIds.has(id);
    const selected = selectedSet.has(id);
    const category = categoryLabel(entry.category);
    const showTitle = title && title !== body && title !== category;
    const isSuggestion = draft || activeTab === "context";

    return (
      <article key={id} id={"profile-entry-" + id} tabIndex={-1}
        className={"prof-card" + (draft ? " is-draft" : "") + (selected ? " is-selected" : "")}
        aria-label={title || category}>
        {editingId === id ? renderInlineEditor(entry, draft) : (
          <>
            {isSuggestion && (
              <div className="prof-suggestion-head">
                {draft && onBatchReview && (
                  <input type="checkbox" checked={selected} disabled={busy || (!selected && selectionFull)}
                    aria-label={text("选择建议", "Select suggestion") + " · " + body.slice(0, 48)}
                    onChange={() => setSelection(prev => {
                      const next = new Map(prev);
                      if (selected) next.delete(id);
                      else next.set(id, entry);
                      return next;
                    })} />
                )}
                <strong>{isProfileObservation(entry) && draft ? text("资料线索", "Context") : category}</strong>
                {showTitle && <span className="prof-card-title">{title}</span>}
                {entry.supersedes_entry_id && (
                  <span className="prof-replacement" title={text("采纳后将替代较早的一条偏好", "Accepting replaces an earlier preference")}>
                    {text("演化更新", "Replacement")}
                  </span>
                )}
              </div>
            )}
            {previous && <p className="prof-evidence-text">{text("原做法", "Previous")} · {profileDisplayText(previous)}</p>}
            <div className="prof-card-body">
              {showTitle && !isSuggestion && <div className="prof-card-title">{title}</div>}
              {alias ? (
                <div className="prof-term-pair">
                  <code>{alias.from}</code>
                  <span className="prof-alias-arrow" aria-hidden="true">→</span>
                  <span>{alias.to}</span>
                </div>
              ) : <p className="prof-card-value">{body}</p>}
            </div>
            <div className="prof-entry-foot">
              <div className="prof-provenance">
                {manual && (
                  <span className="prof-manual" title={text("手动设定优先于自动归纳", "Manual preferences have priority")}>
                    <EditIcon width={12} height={12} />{text("手动设定", "Manual")}
                  </span>
                )}
                {from.key !== "manual" && (
                  <span className="prof-origin"><SourceIcon width={13} height={13} />{from.label}</span>
                )}
                {entry.scope !== "global" && <span>{scopeLabel(entry.scope)}</span>}
                {signal && <span className="prof-signal">{signal}</span>}
                {showEvidence && (
                  <button type="button" className="prof-evidence-toggle" aria-expanded={expanded}
                    onClick={() => toggleEvidence(id)}>
                    {text("依据", "Evidence")}
                    <ChevronDownIcon width={12} height={12} />
                  </button>
                )}
              </div>

              {draft ? (
                <div className="prof-draft-actions">
                  <button type="button" className="ghost-btn prof-btn-xs prof-ignore" disabled={busy}
                    title={text("永久忽略，后续不再提示", "Ignore permanently")}
                    onClick={() => onReview(id, "reject")}>
                    {text("永久忽略", "Ignore")}
                  </button>
                  {onUpdateEntry && (
                    <button type="button" className="ghost-btn prof-btn-xs" disabled={busy} onClick={() => startEditing(entry)}>
                      {text("编辑并采纳", "Edit and accept")}
                    </button>
                  )}
                  <button type="button" className="primary-btn prof-btn-xs" disabled={busy} onClick={() => onReview(id, "confirm")}>
                    <CheckIcon width={13} height={13} />{text("采纳", "Accept")}
                  </button>
                </div>
              ) : (
                <div className="prof-card-tools">
                  {onUpdateEntry && (
                    <>
                      {!manual && !expired && (
                        <button type="button" className="v2-icon-btn prof-promote-btn" disabled={busy}
                          aria-label={text("转为手动保护", "Keep as manual")}
                          title={text("转为手动偏好，自动归纳时保留原文", "Keep as a manual preference, protected from automatic updates")}
                          onClick={() => void applyChange(id, { promote_to_explicit: true })}>
                          <ShieldIcon width={14} height={14} />
                        </button>
                      )}
                      <button type="button" className="v2-icon-btn" aria-pressed={!!entry.pinned} disabled={busy}
                        title={entry.pinned ? text("取消置顶", "Unpin") : text("置顶，优先使用", "Pin for priority")}
                        aria-label={entry.pinned ? text("取消置顶", "Unpin") : text("置顶，优先使用", "Pin for priority")}
                        onClick={() => void applyChange(id, { pinned: !entry.pinned })}>
                        <PinIcon width={14} height={14} filled={entry.pinned} />
                      </button>
                      <button type="button" className="v2-icon-btn" disabled={busy}
                        title={text("编辑", "Edit")} aria-label={text("编辑偏好", "Edit preference")}
                        onClick={() => startEditing(entry)}>
                        <EditIcon width={14} height={14} />
                      </button>
                    </>
                  )}
                  {onDeleteEntry && (
                    <RemovePreference key={entry.updated_at} en={en} busy={busy} onConfirm={() => onDeleteEntry(id)} />
                  )}
                </div>
              )}
            </div>
            {actionError?.id === id && <p className="answer-error prof-inline-err" role="alert">{actionError.message}</p>}
            {showEvidence && expanded && <blockquote className="prof-evidence-text">{excerpt}</blockquote>}
          </>
        )}
      </article>
    );
  };

  return (
    <div className="v2-subview prof-view">
      {sceneTarget && canManage && <ScenarioManager scenarios={scenes.items} en={en}
        initial={sceneTarget === "manage" ? scenes.items.find(s => s.scope === selectedScope) : undefined}
        onClose={() => setSceneTarget(null)}
        onSave={(next, selected, removed) => {
          scenes.replace(next);
          onCloseExportPreview?.();
          if (removed) {
            if (removed === selectedScope) handleScopeSelect("all");
            if (removed === formScope) changeForm({ scope: "" });
            if (removed === editScope) setEditScope("global");
          } else if (selected && (sceneTarget === "add" || (sceneTarget === "manage" &&
              !hasText && !editingId && !scenes.items.some(s => s.scope === selected)))) {
            if (sceneTarget === "manage") openComposerForCategory();
            setScopePicked(true);
            changeForm({ scope: selected });
          } else if (selected && sceneTarget === "edit") setEditScope(selected);
          setSceneTarget(null);
        }} />}
      <div className="v2-stage-header prof-stage-header">
        <div className="v2-stage-header-left prof-stage-left">
          <h1 className="v2-stage-title">{en ? "Profile" : "用户画像"}</h1>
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
                ref={addButtonRef} aria-label={text("添加偏好", "Add preference")} title={text("添加偏好", "Add preference")}
                aria-expanded={composerOpen}
                onClick={() => openComposerForCategory()}
              >
                <PlusIcon width={14} height={14} />
                <span>{en ? "Add preference" : "添加偏好"}</span>
              </button>

              <button type="button" className="ghost-btn prof-btn-sm prof-scenes-open"
                title={text("管理场景", "Manage scenarios")} aria-label={text("管理场景", "Manage scenarios")}
                onClick={() => setSceneTarget("manage")}>
                <SlidersIcon width={14} height={14} />
                <span>{text("管理场景", "Scenarios")}</span>
              </button>
              {onSynthesizeFromKnowledge ? (
                <div className="v2-pop-wrap">
                  <div className="prof-split-group">
                    <button
                      type="button"
                      className="ghost-btn prof-btn-sm prof-split-main"
                      disabled={synthesizing || loading}
                      aria-label={text("更新画像", "Update profile")}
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
                    aria-label={text("复制画像简报", "Copy profile brief")}
                    onClick={() => void handleQuickCopyBrief()}
                    title={text("按场景复制简报，搜索、来源和分类不影响复制内容", "Copy the brief for this scope, independent of search, source and category filters")}
                  >
                    {briefCopied ? (
                      <CheckIcon width={13} height={13} />
                    ) : (
                      <CopyIcon width={13} height={13} />
                    )}
                    <span>{briefCopied ? text("已复制", "Copied") : text("复制简报", "Copy brief")}</span>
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
                    <p className="prof-menu-scope">
                      {text("仅按场景导出", "Export scope")} · {selectedScope === "all" ? text("全部场景", "All scopes") : scopeLabel(selectedScope)}
                    </p>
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
            <button type="button" className="v2-ghost-pill" onClick={onBackToChat} aria-label={text("返回对话", "Back to chat")}
              title={text("返回对话", "Back to chat")}>
              <ChevronLeftIcon width={14} height={14} /><span>{text("返回对话", "Back to chat")}</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* 主体滚动舞台 */}
      <div className="v2-page-scroll" ref={scrollRef}>
        <div className="v2-page-inner prof-inner">
          {!canManage ? (
            <p className="muted-small">{text("需要主人身份才能查看或管理个人画像。", "Sign in as owner to view and manage preferences.")}</p>
          ) : (
            <>
              <div className="prof-bar">
                <div className="prof-view-row">
                  <div className="prof-tabs" role="tablist" aria-label={text("画像视图切换", "Profile views")}>
                    {tabLabels.map(([tab, label], index) => (
                      <button key={tab} type="button" role="tab" id={"prof-tab-" + tab}
                        aria-controls="prof-panel" aria-selected={activeTab === tab}
                        className={"prof-tab" + (tab === "draft" && draftEntries.length ? " has-pending" : "")}
                        tabIndex={activeTab === tab ? 0 : -1} onClick={() => pickTab(tab)}
                        onKeyDown={e => {
                          const n = tabLabels.length;
                          const next = e.key === "ArrowRight" ? (index + 1) % n : e.key === "ArrowLeft" ? (index + n - 1) % n
                            : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
                          if (next < 0) return;
                          e.preventDefault();
                          pickTab(tabLabels[next][0]);
                          document.getElementById("prof-tab-" + tabLabels[next][0])?.focus();
                        }}>
                        <span>{label}</span><span className="prof-tab-count">{byTab[tab].length}</span>
                      </button>
                    ))}
                  </div>

                  {promptBudget && promptBudget.budget_chars > 0 && preferenceCount > 0 && activeTab === "active" && (
                    <div className="prof-budget" ref={budgetRef}>
                      <button type="button" aria-expanded={showBudget} aria-controls={showBudget ? "prof-budget-note" : undefined}
                        aria-label={text("了解画像字数估算", "About the profile size estimate")}
                        onClick={() => setShowBudget(cur => !cur)}>
                        <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true">
                          <circle cx="10" cy="10" r="8" />
                          <circle cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"
                            strokeDasharray={Math.min(100, Math.max(0, 100 * promptBudget.used_chars / promptBudget.budget_chars)) + " 100"} />
                        </svg>
                        {text("预计", "Est.")} {promptBudget.used_chars} / {promptBudget.budget_chars} {text("字", "chars")}
                        <HelpCircleIcon width={14} height={14} />
                      </button>
                      {showBudget && (
                        <div className="prof-budget-note" id="prof-budget-note">
                          <strong>{text("每次对话带上多少偏好？", "How much goes into a chat?")}</strong>
                          <p>{en
                            ? "This estimate uses " + promptBudget.injected_count + " preferences from your core profile. Each question uses relevant preferences only."
                            : "这里按 " + promptBudget.injected_count + " 条常用偏好估算长度。实际对话会按问题挑选相关偏好。"}</p>
                          <p>{text("你可以继续添加偏好，置顶的内容优先使用。", "Keep adding preferences. Pinned ones get priority.")}</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {showSearch && (
                  <div className="prof-filters">
                    <div className="prof-search-wrap">
                      <SearchIcon width={15} height={15} className="prof-search-icon" />
                      <input type="search" className="text-input prof-search-input"
                        placeholder={text("搜索偏好、术语或来源", "Search preferences or sources")}
                        aria-label={text("搜索偏好", "Search preferences")} value={searchQuery}
                        onChange={e => { setSearchQuery(e.target.value); resetBrowsingState(); }} />
                    </div>
                    <select className="select-input" aria-label={text("按分类筛选画像", "Filter by category")}
                      value={categoryFilter} onChange={e => { setCategoryFilter(e.target.value); resetBrowsingState(); }}>
                      <option value="">{text("全部分类", "Category")}</option>
                      {CATEGORIES.map(c => <option key={c.id} value={c.id}>{categoryLabel(c.id)}</option>)}
                    </select>
                    <select className="select-input" aria-label={text("按来源筛选画像", "Filter by source")}
                      value={sourceFilter} onChange={e => { setSource(e.target.value); resetBrowsingState(); }}>
                      <option value="">{text("全部来源", "Source")}</option>
                      {[...sources].map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                    </select>
                    <select className="select-input prof-scope-select" aria-label={text("按场景筛选画像", "Filter by scope")}
                      value={selectedScope} onChange={e => handleScopeSelect(e.target.value)}>
                      <option value="all">{text("全部场景", "Scope")}</option>
                      {scopeOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                    </select>
                  </div>
                )}
                {scenes.failed && <span role="alert">{text("场景加载失败", "Could not load scenarios")}
                  <button type="button" className="v2-ghost-pill" onClick={scenes.retry}>{text("重试", "Retry")}</button></span>}
                {filtering && (
                  <div className="prof-filter-summary">
                    <span role="status">{text("筛选结果", "Matches")} · {filtered.length}</span>
                    <button type="button" className="prof-link" onClick={() => { resetSearch(); handleScopeSelect("all"); }}>
                      <CloseIcon width={13} height={13} />{text("清除筛选", "Clear filters")}
                    </button>
                  </div>
                )}
              </div>

              {legacyQuestions.length > 0 && onCleanupLegacyEntries && !composerOpen && (
                <LegacyQuestions key={JSON.stringify(legacyQuestions.map(item => item.entry_id))}
                  rows={legacyQuestions} en={en} disabled={reviewingId !== null || loading}
                  onCleanup={onCleanupLegacyEntries} />
              )}

              {/* 导出 / 预览浮层面板（跟随浅深色主题，置于顶部立即可见） */}
              {exportPreview ? (
                <div className="prof-preview-sheet" ref={previewRef}>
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
                  {copyFailed && <p role="alert">{text("无法访问剪贴板，请选中下方内容手动复制。", "Clipboard unavailable. Select and copy the text below.")}</p>}
                  {exportPreview.format === "markdown" && !copyFailed ? (
                    <div className="prof-preview-brief">
                      <Markdown source={exportPreview.text} />
                    </div>
                  ) : (
                    <pre className="prof-preview-code">{exportPreview.text}</pre>
                  )}
                </div>
              ) : null}

              {showScenarioSuggestions && (
                <ScenarioSuggestions suggestions={scenes.suggestions} en={en}
                  disabled={loading || synthesizing || reviewingId !== null || formSubmitting}
                  onDecision={(next, accepted) => {
                    scenes.replace(next);
                    if (!accepted) return;
                    onRefresh();
                    if (hasText || editingId || scopePicked || formSubmitting) return;
                    if (accepted.suggestion.drafts) {
                      pickTab("draft");
                      handleScopeSelect(accepted.scope);
                    } else {
                      openComposerForCategory();
                      setScopePicked(true);
                      changeForm({ scope: accepted.scope });
                    }
                  }} />
              )}
              {showFirstTip && !composerOpen && !showScenarioSuggestions && (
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
                      <EditIcon width={16} height={16} />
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
                          placeholder={en ? "Alias, e.g. HQ" : "简称 / 别称（如周报）"}
                          aria-label={en ? "Alias" : "简称或别称"} value={form.aliasFrom}
                          onChange={e => changeForm({ aliasFrom: e.target.value })} />
                        <span className="prof-alias-arrow" aria-hidden="true">→</span>
                        <input type="text" className="text-input" maxLength={120}
                          placeholder={en ? "Meaning, e.g. head office" : "全称 / 含义（如每周进度记录）"}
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
                              if (e.target.value === "new") return setSceneTarget("add");
                              setScopePicked(true);
                              changeForm({ scope: e.target.value });
                            }}>
                            {scopeOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                            <option value="new">{text("＋ 新建场景", "＋ New scenario")}</option>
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
                        : "手动设定立即生效且优先于系统归纳，更新画像时不会被覆盖。"}
                    </p>
                  )}
                  {formError && !duplicate && <p className="answer-error prof-inline-err" role="alert">{formError}</p>}
                </section>
              ) : null}

              <div role="tabpanel" id="prof-panel" aria-labelledby={"prof-tab-" + activeTab} tabIndex={0}>
                {filtered.length === 0 ? (
                  !(activeTab === "active" && composerOpen && !filtering) && (
                    <div className="prof-empty">
                      {loading ? <p>{text("正在同步画像…", "Loading preferences…")}</p> : filtering ? (
                        <p>{text("没有符合筛选条件的内容。", "No entries match these filters.")}</p>
                      ) : activeTab === "draft" ? (
                        <>
                          <CheckIcon width={21} height={21} />
                          <strong>{text("暂无待审建议", "Nothing to review")}</strong>
                          <p>{text("新的偏好建议会出现在这里。采纳后，Savalet 才会在对话中使用。", "New suggestions will appear here. Accept one to use it in future chats.")}</p>
                        </>
                      ) : activeTab === "context" ? (
                        <>
                          <BookmarkNoteIcon width={21} height={21} />
                          <strong>{text("还没有资料线索", "No context yet")}</strong>
                          <p>{text("这里会列出从资料和对话中归纳的主题。你可以将有用的线索转为偏好。", "Topics from your library and chats appear here. You can turn useful ones into preferences.")}</p>
                        </>
                      ) : (
                        <>
                          <EditIcon width={21} height={21} />
                          <strong>{text("写下第一条偏好", "Write your first preference")}</strong>
                          <button type="button" className="ghost-btn prof-btn-sm" onClick={() => openComposerForCategory()}>
                            <PlusIcon width={13} height={13} />{text("添加偏好", "Add preference")}
                          </button>
                        </>
                      )}
                      {!loading && !filtering && activeTab !== "active" && onSynthesizeFromKnowledge && (
                        <button type="button" className="ghost-btn prof-btn-sm" disabled={synthesizing}
                          onClick={() => onSynthesizeFromKnowledge("programmatic")}>
                          <RefreshIcon width={13} height={13} />{text("从知识库和对话中归纳", "Learn from my library and chats")}
                        </button>
                      )}
                    </div>
                  )
                ) : activeTab === "active" ? (
                  <div className="prof-sections">
                    {groups.map(({ spec, items }) => {
                      const Icon = CATEGORY_ICONS[spec.id];
                      const open = !collapsed.has(spec.id);
                      return (
                        <section key={spec.id} className="prof-cat-section">
                          <div className="prof-cat-head">
                            <h3>
                              <button type="button" className="prof-cat-toggle" aria-expanded={open}
                                onClick={() => setCollapsed(previous => {
                                  const next = new Set(previous);
                                  if (open) next.add(spec.id);
                                  else next.delete(spec.id);
                                  return next;
                                })}>
                                <Icon width={16} height={16} />
                                <span>{categoryLabel(spec.id)}</span>
                                <span className="prof-cat-count">{items.length}</span>
                                <ChevronDownIcon width={13} height={13} />
                              </button>
                            </h3>
                            <button type="button" className="prof-cat-add" onClick={() => openComposerForCategory(spec.id)}
                              aria-label={text("添加偏好", "Add preference") + " · " + categoryLabel(spec.id)}>
                              <PlusIcon width={13} height={13} />{text("添加", "Add")}
                            </button>
                          </div>
                          {open && <div className={spec.id === "terminology" ? "prof-term-grid" : "prof-item-list"}>
                            {items.map(renderEntry)}
                          </div>}
                        </section>
                      );
                    })}
                  </div>
                ) : (
                  <div className="prof-draft-view">
                    {activeTab === "context" ? (
                      <p className="prof-observation-note">
                        {text("这些线索默认不发送给 Agent。想继续使用某条线索或已过期的兴趣，可以将它置顶。", "Context stays out of prompts by default. Pin a note or an expired interest to use it in future chats.")}
                      </p>
                    ) : (
                      <div className="prof-draft-bar">
                        {onBatchReview && filtered.length > 1 && (
                          <label>
                            <input type="checkbox"
                              ref={node => { if (node) node.indeterminate = selectedIds.length > 0 && !selectionFull && selectedIds.length < filtered.length; }}
                              checked={selectionFull || selectedIds.length === filtered.length} disabled={reviewingId !== null}
                              onChange={e => setSelection(e.target.checked ? new Map(filtered.slice(0, REVIEW_LIMIT).map(item => [item.entry_id, item])) : new Map())} />
                            {filtered.length <= REVIEW_LIMIT ? text("全选", "Select all")
                              : selectionFull ? text("清空选择", "Clear selection")
                              : text("选中前 " + REVIEW_LIMIT + " 条", "Select first " + REVIEW_LIMIT)}
                          </label>
                        )}
                        {onBatchReview && selectedIds.length > 0 ? (
                          <div className="prof-draft-actions">
                            <button type="button" className="ghost-btn prof-btn-xs" disabled={reviewingId !== null || (!!editingId && selectedSet.has(editingId))}
                              onClick={() => batchReview("reject")}>
                              {text("忽略所选", "Ignore selected")}
                            </button>
                            <button type="button" className="primary-btn prof-btn-xs" disabled={reviewingId !== null || (!!editingId && selectedSet.has(editingId))}
                              onClick={() => batchReview("confirm")}>
                              {text("采纳所选", "Accept selected")} · {selectedIds.length}
                            </button>
                          </div>
                        ) : (
                          <span>{text("核对来源和依据，采纳后才会生效。", "Check the source and evidence before accepting a suggestion.")}</span>
                        )}
                      </div>
                    )}
                    <div className="prof-item-list">{filtered.map(renderEntry)}</div>
                  </div>
                )}
              </div>

              {/* 底部静默可折叠「已忽略记录」抽屉 */}
              {activeTab === "draft" && rejectedEntries.length > 0 ? (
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
                            <span className="prof-chip-badge">
                              {isProfileObservation(entry) ? text("资料线索", "Context") : categoryLabel(entry.category)}
                            </span>
                            {entry.scope !== "global" ? (
                              <span className="prof-chip-badge scope">
                                {scopeLabel(entry.scope)}
                              </span>
                            ) : null}
                            <span className="prof-ignored-text">
                              {entryDisplayTitle(entry) ? `${entryDisplayTitle(entry)} · ` : ""}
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
                            {onDeleteEntry && (
                              <RemovePreference key={entry.updated_at} en={en} ignored busy={isBusyEntry(entry.entry_id)}
                                onConfirm={() => onDeleteEntry(entry.entry_id, { purgeTombstone: true })} />
                            )}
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
