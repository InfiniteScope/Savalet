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

import { isProfileObservation, isTopicSpecificGlobal, profileDisplayText } from "@savalet/contracts/profile-observation";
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
  placeholder: string;
}

const CATEGORIES: readonly CategorySpec[] = [
  {
    id: "terminology",
    label: "术语与简称",
    placeholder: "如：DSH 指 DeepSeekHarness",
  },
  {
    id: "domain_context",
    label: "专业语境",
    placeholder: "如：提到技术术语时默认按计算机 / 电子信息语境理解，跳过基础科普",
  },
  {
    id: "communication",
    label: "回答风格",
    placeholder: "如：先给核心结论再展开，多方案对比优先用表格",
  },
  {
    id: "coding_style",
    label: "工程习惯",
    placeholder: "如：代码示例优先 TypeScript / Rust，保持小模块清晰边界",
  },
  {
    id: "interest",
    label: "关注领域",
    placeholder: "如：本地知识工程、AI Agent 编排与数学建模",
  },
  {
    id: "workflow",
    label: "工作流",
    placeholder: "如：修改代码前先列出影响面与验证步骤",
  },
  {
    id: "constraint",
    label: "硬性边界",
    placeholder: "如：禁止编造不存在的 API、文件路径或测试数据",
  },
];

const CATEGORY_MAP = new Map<string, CategorySpec>(CATEGORIES.map((c) => [c.id, c]));

interface PresetTemplate {
  category: UserProfileCategory;
  chipLabel: string;
  aliasFrom?: string;
  aliasTo?: string;
  label?: string;
  value: string;
  scope?: string;
}

const PRESET_TEMPLATES: readonly PresetTemplate[] = [
  {
    category: "terminology",
    chipLabel: "DSH → DeepSeekHarness",
    aliasFrom: "DSH",
    aliasTo: "DeepSeekHarness",
    value: "DSH 指 DeepSeekHarness",
  },
  {
    category: "terminology",
    chipLabel: "SV → Savalet",
    aliasFrom: "SV",
    aliasTo: "Savalet",
    value: "SV 指 Savalet",
  },
  {
    category: "domain_context",
    chipLabel: "默认计算机/电子信息语境",
    label: "默认专业语境",
    value: "默认按计算机与电子信息工程语境理解术语，无需重复解释入门概念",
  },
  {
    category: "domain_context",
    chipLabel: "优化与统计数学记号",
    label: "数学推导记号",
    value: "数学与建模讨论默认采用优化、概率统计与线性代数标准记号",
    scope: "domain:math_modeling",
  },
  {
    category: "communication",
    chipLabel: "先给结论再展开",
    label: "回答节奏",
    value: "先给核心结论再展开细节，减少寒暄与冗余铺垫",
  },
  {
    category: "communication",
    chipLabel: "对比优先用表格",
    label: "对比呈现",
    value: "多方案权衡与参数对比优先使用紧凑表格呈现",
  },
  {
    category: "coding_style",
    chipLabel: "TypeScript / Rust 优先",
    label: "主力语言栈",
    value: "工程示例优先使用 TypeScript 与 Rust，保持类型清晰与模块解耦",
  },
  {
    category: "interest",
    chipLabel: "AI Agent 与本地知识库",
    label: "核心研究方向",
    value: "长期关注 AI Agent 工程架构、RAG 检索与本地优先知识管理",
  },
  {
    category: "workflow",
    chipLabel: "改前先说影响面",
    label: "变更协作流程",
    value: "改动代码前先说明涉及模块与影响面，完成后运行对应构建与测试",
  },
  {
    category: "constraint",
    chipLabel: "禁止编造路径与数据",
    label: "事实准确性红线",
    value: "严禁编造不存在的文件路径、API 名称或测试结果，不确定时直接说明",
  },
];

interface DomainSpec {
  scope: string;
  label: string;
}

const SCENARIO_DOMAINS: readonly DomainSpec[] = [
  { scope: "global", label: "全局通用" },
  { scope: "domain:open_source", label: "开源与工程" },
  { scope: "domain:math_modeling", label: "数学建模与科研" },
  { scope: "domain:ai_agent", label: "AI 与 Agent" },
  { scope: "domain:design_ui", label: "界面与设计" },
  { scope: "domain:writing", label: "写作与笔记" },
  { scope: "domain:casual_chat", label: "日常闲聊" },
];

const DOMAIN_LABEL_MAP = new Map<string, string>(SCENARIO_DOMAINS.map((d) => [d.scope, d.label]));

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

function scopeLabel(scope: string): string {
  const hit = DOMAIN_LABEL_MAP.get(scope);
  if (hit) return hit;
  if (scope.startsWith("domain:")) return scope.slice(7).replace(/[_-]+/g, " ");
  if (scope.startsWith("ws:")) return `工作区 · ${scope.slice(3)}`;
  return scope;
}

function categoryLabel(category: string): string {
  return CATEGORY_MAP.get(category)?.label ?? category;
}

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

function formatCompactAge(iso?: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 5) return "刚刚";
  if (diffMin < 60) return `${diffMin}m 前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h 前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}d 前`;
  return `${Math.floor(diffDay / 30)}mo 前`;
}

function sourceLabel(entry: ProfileEntry): string {
  switch (entry.evidence?.source_session_id) {
    case "agent:opencode": return "OpenCode";
    case "agent:dsh-headless": return "DSH CLI";
    case "agent:dsh-desktop": return "DSH 桌面";
    default: return "";
  }
}

function formatLearningSignal(entry: ProfileEntry): string {
  const parts: string[] = [];
  if (entry.key.startsWith("interest_recent_") && !entry.pinned) {
    const elapsed = Date.now() - Date.parse(entry.last_seen_at ?? entry.updated_at ?? "");
    if (Number.isFinite(elapsed)) {
      const left = Math.ceil(30 - elapsed / 86_400_000);
      parts.push(left > 0 ? "近期 · 剩 " + Math.min(30, left) + " 天" : "近期 · 已过期");
    }
  } else if (entry.key.startsWith("interest_long_")) parts.push("长期");
  if (typeof entry.observation_count === "number" && entry.observation_count > 1) {
    parts.push(`命中 ${entry.observation_count} 次`);
  }
  const age = formatCompactAge(entry.last_seen_at);
  if (age) parts.push(age);
  return parts.join(" · ");
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

export function ProfileView({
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
  const [activeTab, setActiveTab] = useState<"active" | "draft">("active");
  const selectedScope = exportScope || "all";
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
  const [composerOpen, setComposerOpen] = useState(false);
  const [formCategory, setFormCategory] = useState<UserProfileCategory>("terminology");
  const [formScope, setFormScope] = useState<string>("global");
  const [formAliasFrom, setFormAliasFrom] = useState("");
  const [formAliasTo, setFormAliasTo] = useState("");
  const [formLabel, setFormLabel] = useState("");
  const [formValue, setFormValue] = useState("");
  const [formPinned, setFormPinned] = useState(false);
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
      options.push({ value: d.scope, label: d.label });
    }
    for (const ws of workspaces) {
      const vis = ws.visibility;
      if (!vis || vis.startsWith("blog-public") || ws.id.startsWith("ws_blog") || seen.has(vis)) {
        continue;
      }
      seen.add(vis);
      options.push({ value: vis, label: `工作区 · ${ws.name}` });
    }
    for (const entry of entries) {
      if (!seen.has(entry.scope)) {
        seen.add(entry.scope);
        options.push({ value: entry.scope, label: scopeLabel(entry.scope) });
      }
    }
    return options;
  }, [workspaces, entries]);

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
    [activeEntries, selectedScope, searchQuery],
  );
  const filteredDrafts = useMemo(
    () =>
      draftEntries
        .filter(matchesFilter)
        .sort((a, b) => (b.observation_count ?? 1) - (a.observation_count ?? 1)),
    [draftEntries, selectedScope, searchQuery],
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
    if (nextScope === "all") {
      onExportScopeChange("");
    } else {
      onExportScopeChange(nextScope);
      setFormScope(nextScope);
    }
  };

  const openComposerForCategory = (cat: UserProfileCategory): void => {
    setFormCategory(cat);
    setFormError("");
    setFormScope(selectedScope === "all" ? "global" : selectedScope);
    setComposerOpen(true);
    setActiveTab("active");
  };

  const applyPreset = (preset: PresetTemplate): void => {
    setFormCategory(preset.category);
    if (preset.scope) setFormScope(preset.scope);
    if (preset.category === "terminology") {
      setFormAliasFrom(preset.aliasFrom ?? "");
      setFormAliasTo(preset.aliasTo ?? "");
      setFormLabel("");
      setFormValue("");
    } else {
      setFormLabel(preset.label ?? "");
      setFormValue(preset.value);
    }
    setFormError("");
  };

  const resetComposer = (): void => {
    setFormAliasFrom("");
    setFormAliasTo("");
    setFormLabel("");
    setFormValue("");
    setFormPinned(false);
    setFormError("");
  };

  const handleSubmitAdd = async (): Promise<void> => {
    setFormError("");
    let payload: ManualProfileInput;

    if (formCategory === "terminology") {
      const from = formAliasFrom.trim();
      const to = formAliasTo.trim();
      if (!from || !to) {
        setFormError("请填写简称/别称以及对应的全称/含义。");
        return;
      }
      payload = {
        scope: formScope,
        category: "terminology",
        label: `${from} → ${to}`,
        value: `${from} 指 ${to}`,
        pinned: formPinned,
        meta: { alias_from: from, alias_to: to },
        status: "active",
      };
    } else {
      const trimmedValue = formValue.trim();
      if (!trimmedValue) {
        setFormError("请输入偏好内容。");
        return;
      }
      const trimmedLabel = formLabel.trim();
      payload = {
        scope: formScope,
        category: formCategory,
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
        value: trimmedValue,
        pinned: formPinned,
        status: "active",
      };
    }

    setFormSubmitting(true);
    try {
      await onAddEntry(payload);
      resetComposer();
      setComposerOpen(false);
    } catch (error) {
      setFormError(messageOf(error, "保存偏好失败"));
    } finally {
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

  const categoryPresets = useMemo(
    () => PRESET_TEMPLATES.filter((p) => p.category === formCategory),
    [formCategory],
  );

  const showSearch = activeEntries.length + draftEntries.length >= 6 || searchQuery.length > 0;
  const isBusyEntry = (id: string) => reviewingId === id || reviewingId === "__batch__";

  const renderInlineEditor = (entry: ProfileEntry, isDraft: boolean) => (
    <div className="prof-inline-editor">
      <div className="prof-edit-row">
        <select
          className="select-input prof-compact-select"
          aria-label="选择偏好分类"
          value={editCategory}
          onChange={(e) => setEditCategory(e.target.value as UserProfileCategory)}
        >
          {CATEGORIES.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
        <select
          className="select-input prof-compact-select"
          aria-label="选择生效场景"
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
            placeholder="简称，如 DSH"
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
            placeholder="全称或含义，如 DeepSeekHarness"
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
            placeholder="简短标题（可选）"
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
          {editSaving ? "保存中…" : isDraft ? "保存并采纳" : "保存修改"}
        </button>
        <button
          type="button"
          className="ghost-btn prof-btn-sm"
          disabled={editSaving}
          onClick={cancelEditing}
        >
          取消
        </button>
      </div>
    </div>
  );

  return (
    <div className="v2-subview">
      {/* 顶部统一单行舞台头（消除嵌套双栏头，600px 窄中栏下零截断） */}
      <div className="v2-stage-header prof-stage-header">
        <div className="v2-stage-header-left prof-stage-left">
          <span className="v2-stage-title">用户画像</span>
          <span
            className="v2-scope-pill prof-privacy-pill"
            title={
              activeEntries.length > 0
                ? `仅本地主人可见 · 偏好 ${preferenceCount} 条 · 线索 ${observationCount} 条`
                : "仅本地主人可见，公开访客完全隔离"
            }
          >
            <ShieldIcon width={12} height={12} />
            <span>仅主人可见</span>
          </span>
        </div>

        <div className="v2-stage-header-actions prof-stage-actions" ref={headerMenusRef}>
          {canManage ? (
            <>
              <button
                type="button"
                className="primary-btn prof-btn-sm prof-add-cta"
                onClick={() => {
                  setComposerOpen((cur) => !cur);
                  setFormError("");
                }}
              >
                <PlusIcon width={14} height={14} />
                <span>添加偏好</span>
              </button>

              {onSynthesizeFromKnowledge ? (
                <div className="v2-pop-wrap">
                  <div className="prof-split-group">
                    <button
                      type="button"
                      className="ghost-btn prof-btn-sm prof-split-main"
                      disabled={synthesizing || loading}
                      onClick={() => onSynthesizeFromKnowledge("programmatic")}
                      title="0 模型调用增量归纳目录与近期对话"
                    >
                      <RefreshIcon width={13} height={13} />
                      <span>{synthesizing ? "归纳中…" : "更新画像"}</span>
                    </button>
                    <button
                      type="button"
                      className="ghost-btn prof-btn-sm prof-split-caret"
                      aria-haspopup="menu"
                      aria-expanded={openMenu === "sync"}
                      aria-label="更多归纳选项"
                      disabled={synthesizing || loading}
                      onClick={() => setOpenMenu(openMenu === "sync" ? null : "sync")}
                    >
                      <ChevronDownIcon width={12} height={12} />
                    </button>
                  </div>
                  {openMenu === "sync" ? (
                    <div className="prof-menu" role="menu" aria-label="画像归纳方式">
                      <button
                        type="button"
                        role="menuitem"
                        className="prof-menu-item"
                        onClick={() => {
                          setOpenMenu(null);
                          onSynthesizeFromKnowledge("programmatic");
                        }}
                      >
                        <span className="prof-menu-title">本地归纳</span>
                        <span className="prof-menu-desc">分析目录和对话，不调用模型</span>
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
                        <span className="prof-menu-title">模型归纳</span>
                        <span className="prof-menu-desc">将近期用户发言交给模型，补充有原话依据的偏好</span>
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
                        <span className="prof-menu-title">仅重新加载列表</span>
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
                    title="复制当前范围的画像简报"
                  >
                    {briefCopied ? (
                      <CheckIcon width={13} height={13} />
                    ) : (
                      <CopyIcon width={13} height={13} />
                    )}
                    <span>{briefCopied ? "已复制" : "导出 / 复制"}</span>
                  </button>
                  <button
                    type="button"
                    className="ghost-btn prof-btn-sm prof-split-caret"
                    aria-haspopup="menu"
                    aria-expanded={openMenu === "export"}
                    aria-label="更多导出与预览选项"
                    disabled={exporting || loading}
                    onClick={() => setOpenMenu(openMenu === "export" ? null : "export")}
                  >
                    <ChevronDownIcon width={12} height={12} />
                  </button>
                </div>
                {openMenu === "export" ? (
                  <div className="prof-menu prof-menu-wide" role="menu" aria-label="预览与导出画像">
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
                        <span className="prof-menu-title">复制 Markdown</span>
                        <span className="prof-menu-desc">直接粘贴给 Claude / Cursor / Codex 等外部 Agent</span>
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
                      <span className="prof-menu-title">预览 Markdown</span>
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
                      <span className="prof-menu-title">预览 JSON</span>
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
                      <span className="prof-menu-title">下载 Markdown（.md）</span>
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
                      <span className="prof-menu-title">下载 JSON（.json）</span>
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
                      <span>JSON 包含待审建议</span>
                    </label>
                  </div>
                ) : null}
              </div>
            </>
          ) : null}

          {onBackToChat ? (
            <button type="button" className="v2-ghost-pill" onClick={onBackToChat}>
              返回对话
            </button>
          ) : null}
        </div>
      </div>

      {/* 主体滚动舞台 */}
      <div className="v2-page-scroll">
        <div className="v2-page-inner prof-inner">
          {!canManage ? (
            <p className="muted-small">需要主人身份才能查看或管理个人画像。</p>
          ) : (
            <>
              {/* 单行精简控制条：双视图切换 + 注入预算 + 场景筛选 + 搜索 */}
              <div className="prof-bar">
                <div className="prof-bar-left">
                  <div className="prof-tabs" role="tablist" aria-label="画像视图切换">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "active"}
                      className={activeTab === "active" ? "prof-tab active" : "prof-tab"}
                      onClick={() => setActiveTab("active")}
                    >
                      <span>我的画像</span>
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
                      <span>待审建议</span>
                      <span className="prof-tab-count">{draftEntries.length}</span>
                    </button>
                  </div>

                  {promptBudget && promptBudget.budget_chars > 0 ? (
                    <span
                      className="prof-budget-pill"
                      title={`当前范围有 ${promptBudget.injected_count} 条偏好可用，实际发送内容按任务筛选`}
                    >
                      预计 {promptBudget.used_chars} / {promptBudget.budget_chars} 字
                    </span>
                  ) : activeEntries.length > 0 ? (
                    <span className="prof-budget-pill">
                      手动 {manualActiveCount} · 归纳 {preferenceCount - manualActiveCount} · 线索 {observationCount}
                    </span>
                  ) : null}
                </div>

                <div className="prof-bar-right">
                  <select
                    className="select-input prof-scope-select"
                    aria-label="按场景筛选画像"
                    value={selectedScope}
                    onChange={(e) => handleScopeSelect(e.target.value)}
                  >
                    <option value="all">全部场景</option>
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
                        placeholder="搜索术语或偏好…"
                        aria-label="搜索偏好"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                      />
                    </div>
                  ) : null}
                </div>
              </div>

              {/* 轻量待审提示条（仅在生效视图且有待审时显示一行，零压迫感） */}
              {activeTab === "active" && draftEntries.length > 0 && !composerOpen ? (
                <div className="prof-pending-strip">
                  <span className="prof-pending-text">
                    有 <strong>{draftEntries.length}</strong> 条建议待确认
                  </span>
                  <div className="prof-pending-actions">
                    <button
                      type="button"
                      className="ghost-btn prof-btn-xs"
                      onClick={() => setActiveTab("draft")}
                    >
                      去审阅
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
                          ? "JSON 画像预览"
                          : "发给 Agent 的偏好"}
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
                        <span>{previewCopied ? "已复制" : "复制"}</span>
                      </button>
                      <button
                        type="button"
                        className="ghost-btn prof-btn-xs"
                        onClick={() => onExport(exportPreview.format, "download")}
                      >
                        <DownloadIcon width={13} height={13} />
                        <span>下载</span>
                      </button>
                      {onCloseExportPreview ? (
                        <button
                          type="button"
                          className="v2-icon-btn"
                          aria-label="关闭预览"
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

              {/* 一等公民「+ 添加偏好」面板 */}
              {composerOpen ? (
                <section className="prof-composer" aria-label="添加自定义偏好">
                  <div className="prof-composer-head">
                    <span className="prof-composer-title">添加手动偏好</span>
                    <button
                      type="button"
                      className="v2-icon-btn"
                      aria-label="收起添加表单"
                      onClick={() => setComposerOpen(false)}
                    >
                      <CloseIcon width={14} height={14} />
                    </button>
                  </div>

                  {/* 7 大类胶囊选择 */}
                  <div className="prof-cat-pills" role="radiogroup" aria-label="选择偏好分类">
                    {CATEGORIES.map((cat) => (
                      <button
                        key={cat.id}
                        type="button"
                        role="radio"
                        aria-checked={formCategory === cat.id}
                        className={
                          formCategory === cat.id ? "prof-cat-pill active" : "prof-cat-pill"
                        }
                        onClick={() => {
                          setFormCategory(cat.id);
                          setFormError("");
                        }}
                      >
                        {cat.label}
                      </button>
                    ))}
                  </div>

                  {/* 快捷示例模板 */}
                  {categoryPresets.length > 0 ? (
                    <div className="prof-presets">
                      <span className="prof-presets-label">快捷填入：</span>
                      {categoryPresets.map((preset) => (
                        <button
                          key={preset.chipLabel}
                          type="button"
                          className="prof-preset-chip"
                          onClick={() => applyPreset(preset)}
                        >
                          {preset.chipLabel}
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {/* 术语双栏模式 vs 通用自然语言模式 */}
                  {formCategory === "terminology" ? (
                    <div className="prof-alias-inputs">
                      <input
                        type="text"
                        className="text-input"
                        placeholder="简称 / 别称（如 DSH）"
                        aria-label="简称或别称"
                        maxLength={40}
                        value={formAliasFrom}
                        onChange={(e) => setFormAliasFrom(e.target.value)}
                      />
                      <span className="prof-alias-arrow" aria-hidden="true">
                        →
                      </span>
                      <input
                        type="text"
                        className="text-input"
                        placeholder="全称 / 含义（如 DeepSeekHarness）"
                        aria-label="全称或含义"
                        maxLength={120}
                        value={formAliasTo}
                        onChange={(e) => setFormAliasTo(e.target.value)}
                      />
                    </div>
                  ) : (
                    <div className="prof-general-inputs">
                      <textarea
                        className="text-input prof-textarea"
                        rows={2}
                        maxLength={600}
                        aria-label="偏好描述"
                        placeholder={CATEGORY_MAP.get(formCategory)?.placeholder ?? "输入你的偏好…"}
                        value={formValue}
                        onChange={(e) => setFormValue(e.target.value)}
                      />
                      <input
                        type="text"
                        className="text-input prof-optional-label"
                        maxLength={60}
                        aria-label="简短标题（可选）"
                        placeholder="简短标题（可选，留空自动归类）"
                        value={formLabel}
                        onChange={(e) => setFormLabel(e.target.value)}
                      />
                    </div>
                  )}

                  {/* 底部作用域 + 置顶 + 保障说明 + 提交 */}
                  <div className="prof-composer-foot">
                    <div className="prof-composer-meta">
                      <select
                        className="select-input prof-compact-select"
                        aria-label="生效场景"
                        value={formScope}
                        onChange={(e) => setFormScope(e.target.value)}
                      >
                        {scopeOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <label className="checkbox-row prof-pin-check">
                        <input
                          type="checkbox"
                          checked={formPinned}
                          onChange={(e) => setFormPinned(e.target.checked)}
                        />
                        <span>置顶注入</span>
                      </label>
                    </div>

                    <div className="prof-composer-btns">
                      <button
                        type="button"
                        className="ghost-btn prof-btn-sm"
                        disabled={formSubmitting}
                        onClick={() => setComposerOpen(false)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="primary-btn prof-btn-sm"
                        disabled={formSubmitting}
                        onClick={() => void handleSubmitAdd()}
                      >
                        {formSubmitting ? "保存中…" : "保存并生效"}
                      </button>
                    </div>
                  </div>

                  <p className="prof-assurance">
                    手动设定立即生效且优先于系统归纳，刷新扫描不会覆盖。
                  </p>
                  {formError ? <p className="answer-error prof-inline-err">{formError}</p> : null}
                </section>
              ) : null}

              {/* 视图 A：我的画像（按 7 类清晰分组） */}
              {activeTab === "active" ? (
                groupedActive.length === 0 ? (
                  activeEntries.length === 0 ? (
                    <div className="prof-empty">
                      <p className="prof-empty-title">
                        {loading ? "正在同步画像…" : "暂无生效偏好"}
                      </p>
                      {!loading ? (
                        <div className="prof-starter-grid">
                          <button
                            type="button"
                            className="prof-starter-card"
                            onClick={() => {
                              openComposerForCategory("terminology");
                              applyPreset(PRESET_TEMPLATES[0]!);
                            }}
                          >
                            <span className="prof-starter-head">添加术语简称</span>
                            <span className="prof-starter-desc">如 DSH → DeepSeekHarness</span>
                          </button>
                          <button
                            type="button"
                            className="prof-starter-card"
                            onClick={() => {
                              openComposerForCategory("domain_context");
                              applyPreset(PRESET_TEMPLATES[2]!);
                            }}
                          >
                            <span className="prof-starter-head">设置专业领域</span>
                            <span className="prof-starter-desc">如默认计算机 / 电子信息背景</span>
                          </button>
                          {onSynthesizeFromKnowledge ? (
                            <button
                              type="button"
                              className="prof-starter-card"
                              disabled={synthesizing}
                              onClick={() => onSynthesizeFromKnowledge("programmatic")}
                            >
                              <span className="prof-starter-head">从知识库归纳</span>
                              <span className="prof-starter-desc">本地分析，确认后生效</span>
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <div className="prof-empty-filtered">
                      <span className="muted-small">当前筛选条件下暂无生效条目。</span>
                      <button
                        type="button"
                        className="ghost-btn prof-btn-xs"
                        onClick={() => {
                          handleScopeSelect("all");
                          setSearchQuery("");
                        }}
                      >
                        重置筛选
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
                              <h4 className="prof-cat-title">{spec?.label ?? "资料与对话线索"}</h4>
                              <span className="prof-cat-count">{items.length}</span>
                            </div>
                            {spec ? (
                              <button
                                type="button"
                                className="prof-cat-add"
                                onClick={() => openComposerForCategory(spec.id)}
                                title={`添加一条「${spec.label}」`}
                              >
                                <PlusIcon width={12} height={12} />
                                <span>添加</span>
                              </button>
                            ) : null}
                          </div>
                          {!spec ? (
                            <p className="prof-observation-note">
                              这些线索不随任务发送。想让 Agent 沿用某条做法，可以编辑后转为手动偏好，或直接置顶。
                            </p>
                          ) : null}

                          {isTermSection ? (
                            <div className="prof-term-grid">
                              {items.map((entry) => {
                                const manual = isManualEntry(entry);
                                const pair = parseTerminologyPair(entry);
                                const editing = editingId === entry.entry_id;
                                const signal = formatLearningSignal(entry);
                                return (
                                  <article
                                    key={entry.entry_id}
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
                                                title={entry.pinned ? "取消置顶" : "置顶优先注入"}
                                                aria-label={
                                                  entry.pinned ? "取消置顶" : "置顶优先注入"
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
                                                title="编辑术语"
                                                aria-label="编辑术语"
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
                                                title="删除"
                                                aria-label="删除术语"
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
                                            {manual ? "手动" : "归纳"}
                                          </span>
                                          {entry.pinned ? (
                                            <span className="prof-chip-badge manual">置顶</span>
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
                                const signal = formatLearningSignal(entry);
                                const hasExcerpt = Boolean(entry.evidence?.excerpt?.trim());
                                const excerptOpen = expandedEvidenceIds.has(entry.entry_id);
                                const editing = editingId === entry.entry_id;

                                return (
                                  <article
                                    key={entry.entry_id}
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
                                                  ? "手动设定：最高优先级，系统归纳不会覆盖"
                                                  : "根据对话或知识库归纳"
                                              }
                                            >
                                              {manual ? "手动" : sourceLabel(entry) || (isProfileObservation(entry) ? "线索" : "自动归纳")}
                                            </span>
                                            {entry.pinned ? (
                                              <span className="prof-chip-badge manual">置顶</span>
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
                                                  title="转为手动设定（固定并不再被自动覆盖）"
                                                  disabled={isBusyEntry(entry.entry_id)}
                                                  onClick={() =>
                                                    void onUpdateEntry(entry.entry_id, {
                                                      promote_to_explicit: true,
                                                    })
                                                  }
                                                >
                                                  转为手动保护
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
                                                  title={entry.pinned ? "取消置顶" : "置顶优先注入"}
                                                  aria-label={
                                                    entry.pinned ? "取消置顶" : "置顶优先注入"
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
                                                  title="编辑"
                                                  aria-label="编辑偏好"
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
                                                  title="删除"
                                                  aria-label="删除偏好"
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
                                              <span>依据</span>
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
                        确认后才会用于后续对话。外部建议可展开核对原话。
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
                            全部采纳（{filteredDrafts.length}）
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
                            全部忽略
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {filteredDrafts.length === 0 ? (
                    <div className="prof-empty-filtered">
                      <span className="muted-small">
                        暂无待审建议。系统在对话或目录扫描中发现新偏好时会收纳于此。
                      </span>
                    </div>
                  ) : (
                    <div className="prof-item-list">
                      {filteredDrafts.map((entry) => {
                        const title = entryDisplayTitle(entry);
                        const signal = formatLearningSignal(entry);
                        const hasExcerpt = Boolean(entry.evidence?.excerpt?.trim());
                        const excerptOpen = expandedEvidenceIds.has(entry.entry_id);
                        const editing = editingId === entry.entry_id;
                        const previous = entry.supersedes_entry_id
                          ? activeEntries.find(item => item.entry_id === entry.supersedes_entry_id) : undefined;
                        const highFreq = (entry.observation_count ?? 1) >= 3;

                        return (
                          <article key={entry.entry_id} className="prof-card is-draft">
                            {editing ? (
                              renderInlineEditor(entry, true)
                            ) : (
                              <>
                                <div className="prof-card-head">
                                  <div className="prof-card-badges">
                                    {sourceLabel(entry) && <span className="prof-chip-badge scope">{sourceLabel(entry)}</span>}
                                    <span className="prof-chip-badge cat">
                                      {isProfileObservation(entry) ? "资料线索" : categoryLabel(entry.category)}
                                    </span>
                                    {entry.scope !== "global" ? (
                                      <span className="prof-chip-badge scope">
                                        {scopeLabel(entry.scope)}
                                      </span>
                                    ) : null}
                                    {entry.supersedes_entry_id ? (
                                      <span
                                        className="prof-chip-badge evolve"
                                        title="采纳后将自动替代较早的一条冲突偏好"
                                      >
                                        演化更新
                                      </span>
                                    ) : null}
                                    {highFreq ? (
                                      <span className="prof-chip-badge manual">多次出现</span>
                                    ) : null}
                                    {title ? (
                                      <span className="prof-card-title">{title}</span>
                                    ) : null}
                                  </div>
                                  {signal ? <span className="prof-signal">{signal}</span> : null}
                                </div>

                                {previous && <p className="prof-evidence-text">原做法 · {profileDisplayText(previous)}</p>}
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
                                      <span>依据</span>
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
                                    采纳
                                  </button>
                                  {onUpdateEntry ? (
                                    <button
                                      type="button"
                                      className="ghost-btn prof-btn-xs"
                                      disabled={isBusyEntry(entry.entry_id)}
                                      onClick={() => startEditing(entry)}
                                    >
                                      编辑并采纳
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="ghost-btn prof-btn-xs"
                                    title="永久忽略，后续扫描与对话不再重复询问"
                                    disabled={isBusyEntry(entry.entry_id)}
                                    onClick={() => onReview(entry.entry_id, "reject")}
                                  >
                                    永久忽略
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
                    <span>已忽略记录（{rejectedEntries.length} 条 · 不再提示）</span>
                  </button>

                  {ignoredOpen ? (
                    <div className="prof-ignored-list">
                      {rejectedEntries.map((entry) => (
                        <div key={entry.entry_id} className="prof-ignored-row">
                          <div className="prof-ignored-main">
                            <span className="prof-chip-badge inferred">
                              {isProfileObservation(entry) ? "资料线索" : categoryLabel(entry.category)}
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
                                恢复
                              </button>
                            ) : null}
                            {onDeleteEntry ? (
                              <button
                                type="button"
                                className="v2-icon-btn danger"
                                title="彻底清除（连同忽略记录一并移除）"
                                aria-label="彻底清除忽略记录"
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
