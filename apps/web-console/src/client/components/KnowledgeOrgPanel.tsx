/**
 * 知识库分区（Partition）与分组（Group）管理原型面板（借鉴 dsh-knowledge）。
 *
 * 交互心智：
 * - 分区 = 独立知识库，对应唯一作用域，内部可挂载 1 个或多个本机根目录；
 *   进入任意分区后可点击“+ 向此分区添加目录”，新目录增量扫描入库并更新统一目录画像；
 * - 分组 = 纯展示分类，用于将相似分区归类（如“开源项目”），绝不影响权限与证据来源。
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import type {
  FolderPickResult,
  KnowledgeGroup,
  KnowledgePartitionInfo,
  PartitionRagOverrides,
  RagSettingsSnapshot,
  SearchMode,
  WorkspaceInfo,
} from "../lib/types.ts";
import type { DirectoryImportMode } from "./Dialogs.tsx";
import { CatalogPanel } from "./CatalogPanel.tsx";
import { usePathActions, type PathMenuBindings } from "./PathActions.tsx";
import { disconnectDetails, libraryPaths, LibraryDetails, type LibraryActions } from "./LibraryDetails.tsx";
import { ActionMenu, ConfirmAction, type ActionItem } from "./ActionMenu.tsx";
import { libraryList, indexLabel } from "../lib/library-list.ts";
import { allFrozen, folderLabel } from "../lib/folder-activity.ts";
import { folderActions, FolderNotice, type FolderControls } from "./FolderActivity.tsx";
import { CloseIcon, EditIcon, SearchIcon, TrashIcon, ChatFolderIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, FolderIcon, MoreIcon, PlusIcon, RefreshIcon } from "./icons.tsx";
import { t } from "../lib/i18n.ts";
import type { UiLanguage } from "../lib/theme.ts";
import type { AttachWorkspacePdf } from "../lib/types.ts";
import { retainAdvancedOverrides, vectorPolicy, vectorRootCount } from "../lib/partition-retrieval.ts";

export interface KnowledgeOrgPanelProps extends LibraryActions {
  onAttachPdf?: AttachWorkspacePdf;
  language?: UiLanguage;
  partitions: KnowledgePartitionInfo[];
  ragSettings?: RagSettingsSnapshot | null;
  loading: boolean;
  error: string;
  canManage: boolean;
  activePartitionId: string;
  indexQueueDepth?: number;
  /** 内联目录预览确认卡片，直接显示在知识库面板顶部，不依赖容易被扩展拦截的全屏遮罩弹窗。 */
  importPreviewSlot?: ReactNode;
  refreshToken: number;
  selectedPartitionId: string | null;
  onSelectDetail: (id: string | null) => void;
  onRefresh: () => Promise<void>;
  onPickFolder: () => Promise<FolderPickResult>;
  onRequestImportDirectory: (input: {
    root_path: string;
    name?: string;
    defaultMode: DirectoryImportMode;
    defaultPartitionId?: string | null;
    defaultGroupId?: string | null;
  }) => Promise<void>;
  onCreateGroup: (name: string) => Promise<void>;
  onRenameGroup: (groupId: string, name: string) => Promise<void>;
  onDeleteGroup: (groupId: string) => Promise<void>;
}

function PartitionRagOverrideBox({
  partition,
  ragSettings,
  disabled,
  onSave,
}: {
  partition: KnowledgePartitionInfo;
  ragSettings: RagSettingsSnapshot | null;
  disabled: boolean;
  onSave: (overrides: PartitionRagOverrides | null) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const ov = partition.rag_overrides;
  const [includeDefault, setIncludeDefault] = useState<boolean>(
    ov?.include_in_default_search !== false,
  );
  const [embedMode, setEmbedMode] = useState(vectorPolicy(ov?.embed_enabled));
  const [searchMode, setSearchMode] = useState<"" | SearchMode>(ov?.search_mode ?? "");
  const [topK, setTopK] = useState<string>(ov?.top_k !== undefined ? String(ov.top_k) : "");
  const [adjacent, setAdjacent] = useState<string>(
    ov?.adjacent_chunks !== undefined ? String(ov.adjacent_chunks) : "",
  );
  const [vectorWeight, setVectorWeight] = useState<string>(
    ov?.rrf_vector_weight !== undefined ? String(ov.rrf_vector_weight) : "",
  );
  const [smartChunk, setSmartChunk] = useState<"" | "on" | "off">(
    typeof ov?.smart_chunk === "boolean" ? (ov.smart_chunk ? "on" : "off") : "",
  );
  const [chunkSize, setChunkSize] = useState<string>(
    ov?.chunk_size_chars !== undefined ? String(ov.chunk_size_chars) : "",
  );
  const [chunkOverlap, setChunkOverlap] = useState<string>(
    ov?.chunk_overlap_chars !== undefined ? String(ov.chunk_overlap_chars) : "",
  );

  useEffect(() => {
    const nextOv = partition.rag_overrides;
    setIncludeDefault(nextOv?.include_in_default_search !== false);
    setEmbedMode(vectorPolicy(nextOv?.embed_enabled));
    setSearchMode(nextOv?.search_mode ?? "");
    setTopK(nextOv?.top_k !== undefined ? String(nextOv.top_k) : "");
    setAdjacent(nextOv?.adjacent_chunks !== undefined ? String(nextOv.adjacent_chunks) : "");
    setVectorWeight(
      nextOv?.rrf_vector_weight !== undefined ? String(nextOv.rrf_vector_weight) : "",
    );
    setSmartChunk(
      typeof nextOv?.smart_chunk === "boolean" ? (nextOv.smart_chunk ? "on" : "off") : "",
    );
    setChunkSize(nextOv?.chunk_size_chars !== undefined ? String(nextOv.chunk_size_chars) : "");
    setChunkOverlap(
      nextOv?.chunk_overlap_chars !== undefined ? String(nextOv.chunk_overlap_chars) : "",
    );
  }, [partition.id, ov?.include_in_default_search, ov?.embed_enabled, ov?.search_mode, ov?.top_k,
    ov?.adjacent_chunks, ov?.rrf_vector_weight, ov?.smart_chunk, ov?.chunk_size_chars, ov?.chunk_overlap_chars]);

  const overrideCount = ov ? Object.keys(ov).length : 0;
  const gRet = ragSettings?.retrieval;
  const gChunk = ragSettings?.chunking;
  const vectorRoots = vectorRootCount(partition.roots, embedMode);
  const lexicalOnly = vectorRoots === 0;
  const hybrid = !lexicalOnly && (searchMode || gRet?.search_mode || "hybrid") === "hybrid";

  const buildPayload = (): PartitionRagOverrides | null => {
    const out = retainAdvancedOverrides(ov);
    if (!includeDefault) out.include_in_default_search = false;
    if (embedMode === "on") out.embed_enabled = true;
    else if (embedMode === "off") out.embed_enabled = false;
    if (searchMode) out.search_mode = searchMode;
    if (topK.trim()) {
      const n = Number(topK);
      if (Number.isFinite(n)) out.top_k = Math.max(1, Math.min(30, Math.trunc(n)));
    }
    if (adjacent.trim()) {
      const n = Number(adjacent);
      if (Number.isFinite(n)) out.adjacent_chunks = Math.max(0, Math.min(3, Math.trunc(n)));
    }
    if (vectorWeight.trim()) {
      const n = Number(vectorWeight);
      if (Number.isFinite(n)) out.rrf_vector_weight = Math.max(0.1, Math.min(5, n));
    }
    if (smartChunk === "on") out.smart_chunk = true;
    else if (smartChunk === "off") out.smart_chunk = false;
    if (chunkSize.trim()) {
      const n = Number(chunkSize);
      if (Number.isFinite(n)) out.chunk_size_chars = Math.max(200, Math.min(6000, Math.trunc(n)));
    }
    if (chunkOverlap.trim()) {
      const n = Number(chunkOverlap);
      if (Number.isFinite(n)) out.chunk_overlap_chars = Math.max(0, Math.min(1200, Math.trunc(n)));
    }
    return Object.keys(out).length > 0 ? out : null;
  };

  return (
    <div className="korg-rag-box">
      <button
        type="button"
        className="korg-rag-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="korg-rag-toggle-title">
          {open ? <ChevronDownIcon /> : <ChevronRightIcon />} 检索与分块设置
        </span>
        <span className={overrideCount > 0 ? "tag tag-jade" : "tag"}>
          {overrideCount > 0 ? `已自定义 ${overrideCount} 项` : "继承全局"}
        </span>
      </button>

      {open ? (
        <div className="korg-rag-body">
          <label
            className="korg-rag-check-row"
            title="关闭后仅在手动选中该分区时参与检索"
          >
            <input
              type="checkbox"
              checked={includeDefault}
              disabled={disabled}
              onChange={(e) => setIncludeDefault(e.target.checked)}
            />
            <span>参与默认全局检索</span>
          </label>

          <div className="korg-rag-field">
            <span className="korg-small-label">向量索引策略</span>
            <div className="korg-seg-3" role="group" aria-label="向量索引策略">
              {(
                [
                  ["default", "按目录"],
                  ["on", "开启向量"],
                  ["off", "仅词法"],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  disabled={disabled}
                  className={embedMode === val ? "korg-seg-btn active" : "korg-seg-btn"}
                  aria-pressed={embedMode === val}
                  onClick={() => setEmbedMode(val)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="korg-rag-grid-2">
            <label className="korg-rag-field">
              <span className="korg-small-label">Top-K</span>
              <input
                type="number"
                className="text-input korg-rag-input"
                min={1}
                max={30}
                value={topK}
                disabled={disabled}
                placeholder={`全局 ${gRet?.top_k ?? 6}`}
                onChange={(e) => setTopK(e.target.value)}
              />
            </label>

            <label className="korg-rag-field">
              <span className="korg-small-label">相邻分块 (0-3)</span>
              <input
                type="number"
                className="text-input korg-rag-input"
                min={0}
                max={3}
                value={adjacent}
                disabled={disabled}
                placeholder={`全局 ${gRet?.adjacent_chunks ?? 1}`}
                onChange={(e) => setAdjacent(e.target.value)}
              />
            </label>

            <label className="korg-rag-field">
              <span className="korg-small-label">检索模式</span>
              <select
                className="select-input korg-rag-input"
                value={lexicalOnly ? "lexical" : searchMode}
                disabled={disabled || lexicalOnly}
                onChange={(e) => setSearchMode(e.target.value as "" | SearchMode)}
              >
                <option value="">全局 · {gRet?.search_mode === "vector" ? "纯向量" : gRet?.search_mode === "lexical" ? "纯词法" : "混合"}</option>
                <option value="hybrid">混合</option>
                <option value="lexical">纯词法</option>
                <option value="vector">纯向量</option>
              </select>
            </label>

            <label className="korg-rag-field">
              <span className="korg-small-label">向量权重</span>
              <input
                type="number"
                className="text-input korg-rag-input"
                min={0.1}
                max={5}
                step={0.1}
                value={hybrid ? vectorWeight : ""}
                disabled={disabled || !hybrid}
                placeholder={hybrid ? `全局 ${(gRet?.rrf_vector_weight ?? 1).toFixed(1)}` : "仅混合检索"}
                onChange={(e) => setVectorWeight(e.target.value)}
              />
            </label>

            <label className="korg-rag-field">
              <span className="korg-small-label">分块大小(字)</span>
              <input
                type="number"
                className="text-input korg-rag-input"
                min={200}
                max={6000}
                step={50}
                value={chunkSize}
                disabled={disabled}
                placeholder={`全局 ${gChunk?.chunk_size_chars ?? 1200}`}
                onChange={(e) => setChunkSize(e.target.value)}
              />
            </label>

            <label className="korg-rag-field">
              <span className="korg-small-label">重叠大小(字)</span>
              <input
                type="number"
                className="text-input korg-rag-input"
                min={0}
                max={1200}
                step={20}
                value={chunkOverlap}
                disabled={disabled}
                placeholder={`全局 ${gChunk?.chunk_overlap_chars ?? 160}`}
                onChange={(e) => setChunkOverlap(e.target.value)}
              />
            </label>
          </div>

          <label className="korg-rag-field">
            <span className="korg-small-label">智能结构分段</span>
            <select
              className="select-input korg-rag-input"
              value={smartChunk}
              disabled={disabled}
              onChange={(e) => setSmartChunk(e.target.value as "" | "on" | "off")}
            >
              <option value="">继承全局（{gChunk?.smart_chunk === false ? "关闭" : "开启"}）</option>
              <option value="on">开启智能结构分段</option>
              <option value="off">仅按分隔符切分</option>
            </select>
          </label>

          <p className="korg-rag-note" aria-live="polite">
            {lexicalOnly ? "只用关键词检索，保留已有向量。" :
              vectorRoots < partition.roots.length ? `${vectorRoots}/${partition.roots.length} 个目录启用向量，其余只用关键词。` :
              "向量检索需要先配置向量模型。"}
            {chunkSize.trim() || chunkOverlap.trim() || smartChunk || ov?.smart_chunk !== undefined ||
              ov?.chunk_size_chars || ov?.chunk_overlap_chars ? "更改分块后，重建索引可更新已有资料。" : ""}
          </p>

          <div className="korg-rag-actions">
            <button
              type="button"
              className="ghost-btn korg-mini-btn"
              disabled={disabled || overrideCount === 0}
              onClick={() => void onSave(null)}
            >
              恢复继承
            </button>
            <button
              type="button"
              className="primary-btn korg-mini-btn"
              disabled={disabled}
              onClick={() => void onSave(buildPayload())}
            >
              保存分区设置
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const LibraryRow = memo(function LibraryRow({
  partition, isCurrentChat, language, setSelectedPartitionId, onSelectChatPartition, bindMenu, folderControls,
}: {
  partition: KnowledgePartitionInfo;
  isCurrentChat: boolean;
  bindMenu: (item: KnowledgePartitionInfo, active: boolean) => {
    context: PathMenuBindings; button: ReturnType<ReturnType<typeof usePathActions>["trigger"]>;
  } | undefined;
  folderControls: FolderControls;
  language: UiLanguage;
  setSelectedPartitionId: (id: string) => void;
  onSelectChatPartition: (id: string) => void;
}) {
  const scopeLabel = t(language, isCurrentChat ? "korg.clearScope" : "korg.useInChat");
  const en = language === "en";
  const actions = bindMenu(partition, isCurrentChat);
  const frozen = allFrozen(partition.roots);
  const status = folderLabel(partition.roots, en);
  const more = (en ? "Folder actions · " : "目录操作 · ") + partition.name;
  return (
    <article {...actions?.context} tabIndex={-1} className={isCurrentChat ? "korg-pt-card korg-pt-card-active" : "korg-pt-card"}>
      <button type="button" className="korg-open" data-library={partition.id}
        aria-label={t(language, "korg.enter") + " " + partition.name}
        onClick={() => setSelectedPartitionId(partition.id)}>
        <FolderIcon width={17} height={17}/>
        <span className="korg-info">
          <strong>{partition.name}</strong>
          <span className="korg-attributes">
            {status && <span className="sv-folder-status">{status}</span>}
            {!frozen && <span>{indexLabel(partition, en)}</span>}
            {partition.roots.length > 1 && <span className="tag">
              {partition.roots.length}{language === "en" ? " folders" : " 个目录"}
            </span>}
            {partition.rag_overrides?.include_in_default_search === false ? (
              <span className="tag">{t(language, "korg.manualOnly")}</span>
            ) : null}
            {partition.effective_embed_enabled === false ? (
              <span className="tag">{t(language, "korg.lexicalOnly")}</span>
            ) : null}
            {partition.roots.some((root) => root.is_default_notes) ? (
              <span className="tag" title="Savalet 默认笔记产出目录">
                {t(language, "korg.defaultNotes")}
              </span>
            ) : !partition.protected && partition.roots.some((root) => root.allow_owner_write) ? (
              <span className="tag" title="允许受控写入（逐次确认）">
                {t(language, "korg.writable")}
              </span>
            ) : null}
            {partition.protected ? <span className="tag">{t(language, "korg.public")}</span> : null}
          </span>
        </span>
      </button>
      <button type="button" className="korg-use" title={scopeLabel} aria-label={scopeLabel + " · " + partition.name}
        disabled={frozen && !isCurrentChat}
        aria-pressed={isCurrentChat} onClick={() => onSelectChatPartition(isCurrentChat ? "" : partition.id)}>
        {isCurrentChat ? <CheckIcon/> : <ChatFolderIcon/>}
      </button>
      {actions && <button type="button" className="korg-more" title={more} aria-label={more} {...actions.button}><MoreIcon/></button>}
      <FolderNotice controls={folderControls} roots={partition.roots} en={en}/>
    </article>
  );
});

export function KnowledgeOrgPanel({
  onAttachPdf,
  language = "zh",
  groups,
  partitions,
  ragSettings = null,
  loading,
  error,
  canManage,
  canManageLocal,
  activePartitionId,
  indexQueueDepth = 0,
  importPreviewSlot = null,
  refreshToken,
  onSelectChatPartition,
  onOpenRecallTestForPartition,
  selectedPartitionId,
  onSelectDetail: setSelectedPartitionId,
  onRefresh,
  onPickFolder,
  onRequestImportDirectory,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onUpdatePartition,
  onDeletePartition,
  onRemovePartitionRoot,
  onToggleRootWritePolicy,
  onOpenDefaultNotesSettings,
  onScanPartition,
  onScanWorkspace,
  folderControls,
}: KnowledgeOrgPanelProps) {
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [showManualPath, setShowManualPath] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [groupMenu, setGroupMenu] = useState<{ group: KnowledgeGroup; anchor: HTMLElement } | null>(null);
  const [removing, setRemoving] = useState<KnowledgeGroup | null>(null);
  const [query, setQuery] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const en = language === "en";
  const { filter, sections, ungrouped, count } = useMemo(() => libraryList(groups, partitions, query), [groups, partitions, query]);
  const [searchCollapsed, setSearchCollapsed] = useState<Record<string, boolean>>({});
  const currentGroups = filter ? searchCollapsed : collapsedGroups;
  const changeGroups = filter ? setSearchCollapsed : setCollapsedGroups;
  const showSearch = groups.length + partitions.length > 3 || !!query;
  const showEmpty = !importPreviewSlot && !partitions.length && !groups.length && !loading && !error;
  const loadError = error && <div className="answer-error" role="alert">
    {error}
    <button type="button" className="ghost-btn korg-mini-btn" disabled={loading || !!busyKey}
      onClick={() => void onRefresh()}>{en ? "Retry" : "重试"}</button>
  </div>;
  const noResults = filter && !count && !sections.length;

  const handleLibraryKeys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const { key, target } = event;
    if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === "f" && search.current) {
      event.preventDefault();
      search.current.select();
      return;
    }
    const inSearch = target === search.current;
    if (!inSearch && !(target instanceof HTMLElement && target.classList.contains("korg-open"))) return;
    if (key === "Escape" && query) {
      event.preventDefault();
      setQuery("");
      search.current?.focus();
      return;
    }
    if (!["ArrowUp", "ArrowDown"].includes(key) && !(inSearch && key === "Enter")) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".korg-open"));
    if (!rows.length) return;
    event.preventDefault();
    if (key === "Enter") { rows[0]?.click(); return; }
    const index = rows.findIndex(row => row === target);
    const next = key === "ArrowDown" ? index + 1 : index < 0 ? rows.length - 1 : index - 1;
    (rows[next] ?? search.current)?.focus();
  };
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState("");
  const list = useRef<HTMLElement>(null);
  const remembered = useRef<{ top: number; id: string } | null>(null);
  useLayoutEffect(() => {
    const rail = list.current?.closest<HTMLElement>(".v2-right-body");
    if (!rail) return;
    if (selectedPartitionId || importPreviewSlot) {
      rail.scrollTop = 0;
      if (selectedPartitionId && !importPreviewSlot) list.current?.querySelector<HTMLElement>(".sv-folder-back")?.focus({ preventScroll: true });
      return;
    }
    const from = remembered.current;
    if (from) {
      rail.scrollTop = from.top;
      const row = Array.from(rail.querySelectorAll<HTMLButtonElement>(".korg-open")).find(button => button.dataset.library === from.id);
      row?.focus({ preventScroll: true });
      remembered.current = null;
    }
  }, [selectedPartitionId, !!importPreviewSlot]);
  useEffect(() => {
    setGroupMenu(null);
    setShowManualPath(false);
    setShowNewGroup(false);
    setFeedback(null);
  }, [selectedPartitionId]);
  const [feedback, setFeedback] = useState<{ text: string; tone: "info" | "error" } | null>(null);

  useEffect(() => {
    if (!feedback || feedback.tone === "error") return;
    const timeout = window.setTimeout(() => setFeedback(null), 3600);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  const openPartition = useCallback((id: string) => {
    const rail = list.current?.closest(".v2-right-body");
    remembered.current = { top: rail?.scrollTop ?? 0, id };
    setSelectedPartitionId(id);
  }, [setSelectedPartitionId]);

  const [disconnect, setDisconnect] = useState<KnowledgePartitionInfo | null>(null);
  const { bind, trigger, menu } = usePathActions(en);
  const [manageFolders, setManageFolders] = useState<string | null>(null);
  const savingFolder = !!folderControls.operation && !folderControls.operation.error;
  const runAction = useCallback(async (key: string, fn: () => Promise<void>, successText?: string) => {
    setBusyKey(key);
    setFeedback(null);
    try {
      await fn();
      if (successText) setFeedback({ text: successText, tone: "info" });
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : "操作失败", tone: "error" });
    } finally {
      setBusyKey(null);
    }
  }, []);
  const bindMenu = useCallback((item: KnowledgePartitionInfo, active: boolean) => {
    const paths = libraryPaths(item);
    if (!paths) return;
    const many = item.roots.length > 1;
    const choicesFor = () => {
      const choices: ActionItem[] = [
        { label: allFrozen(item.roots) ? (en ? "Folder details" : "查看目录详情") : en ? "Browse files" : "查看文件",
          icon: <FolderIcon width={15} height={15}/>, select: () => openPartition(item.id) },
      ];
      const frozen = allFrozen(item.roots);
      if (active || !frozen) choices.push({
        label: t(language, active ? "korg.clearScope" : "korg.useInChat"), icon: <ChatFolderIcon width={15} height={15}/>,
        select: () => onSelectChatPartition(active ? "" : item.id),
      });
      if (!busyKey && !frozen && !savingFolder) choices.push({
        label: en ? "Scan for changes" : "增量扫描", icon: <RefreshIcon width={15} height={15}/>,
        select: () => void runAction("scan", () => onScanPartition(item.id)),
      });
      if (canManageLocal && !busyKey) choices.push(...folderActions(folderControls, item.roots, en, () => {
        setManageFolders(item.id);
        openPartition(item.id);
      }));
      const hasNotes = item.roots.some(r => r.is_default_notes);
      if (canManageLocal && hasNotes && onOpenDefaultNotesSettings) choices.push({
        label: en ? "Change notes location" : "更改笔记位置", icon: <FolderIcon width={15} height={15}/>,
        select: onOpenDefaultNotesSettings,
      });
      if (!busyKey && !savingFolder && canManageLocal && !item.protected && !hasNotes) choices.push({
        label: many ? (en ? "Disconnect library" : "解绑知识库") : (en ? "Remove folder" : "移除目录"),
        icon: <TrashIcon width={15} height={15}/>, danger: true, select: () => setDisconnect(item),
      });
      return choices;
    };
    const label = many ? (en ? "Copy all paths" : "复制全部路径") : undefined;
    return { context: bind(paths, choicesFor, label), button: trigger(paths, choicesFor, label) };
  }, [bind, trigger, busyKey, canManageLocal, en, language, folderControls, savingFolder, onOpenDefaultNotesSettings, onScanPartition, onSelectChatPartition, openPartition, runAction]);

  if (!canManage) {
    return (
      <p className="drawer-empty">
        登录后可管理知识库分区与分组。
      </p>
    );
  }

  const selectedPartition =
    selectedPartitionId !== null
      ? (partitions.find((item) => item.id === selectedPartitionId) ?? null)
      : null;

  const handlePickForMode = async (
    defaultMode: DirectoryImportMode,
    targetPartitionId: string | null = null,
    targetGroupId: string | null = null,
  ) => {
    await runAction("pick", async () => {
      const picked = await onPickFolder();
      if (picked.path.length === 0) {
        if (!picked.cancelled) {
          setShowManualPath(true);
          setFeedback({
            text: picked.message || "系统对话框不可用，请在下方手动粘贴本机目录路径。",
            tone: "info",
          });
        }
        return;
      }
      await onRequestImportDirectory({
        root_path: picked.path,
        name: picked.name,
        defaultMode,
        defaultPartitionId: targetPartitionId,
        defaultGroupId: targetGroupId,
      });
    });
  };

  const handleManualSubmit = async (
    event: FormEvent,
    defaultMode: DirectoryImportMode,
    targetPartitionId: string | null = null,
  ) => {
    event.preventDefault();
    const trimmed = manualPath.trim();
    if (!trimmed) {
      setFeedback({ text: "请先输入或粘贴本机目录绝对路径。", tone: "error" });
      return;
    }
    await runAction("inspect-manual", async () => {
      await onRequestImportDirectory({
        root_path: trimmed,
        defaultMode,
        defaultPartitionId: targetPartitionId,
      });
      setManualPath("");
      setShowManualPath(false);
    });
  };

  const handleCreateGroupSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newGroupName.trim();
    if (!trimmed) {
      setFeedback({ text: "请输入分组名称。", tone: "error" });
      return;
    }
    await runAction(
      "create-group",
      async () => {
        await onCreateGroup(trimmed);
        setNewGroupName("");
        setShowNewGroup(false);
        setQuery("");
      },
      `已创建分组「${trimmed}」。`,
    );
  };

  const manualForm = showManualPath && canManageLocal ? (
        <form
          className="korg-inline-box"
          onSubmit={(event) => void handleManualSubmit(event, selectedPartition ? "append_root" : "new_partition", selectedPartition?.id)}
        >
          <label className="field-label" htmlFor="manual-dir-path">
            {en ? "Local folder path" : "本机目录路径"}
          </label>
          <div className="korg-inline-form">
            <input
              id="manual-dir-path" autoFocus onKeyDown={event => {
                if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); setShowManualPath(false); }
              }}
              className="text-input"
              type="text"
              value={manualPath}
              placeholder={en ? "Paste an absolute path" : "粘贴绝对路径，预览确认后入库"}
              onChange={(event) => setManualPath(event.target.value)}
            />
            <button type="submit" className="primary-btn" disabled={busyKey !== null}>
              {en ? "Preview" : "预览"}
            </button>
          </div>
        </form>
      ) : null;

  // ---------- 分区详情视图 ----------
  if (selectedPartition) {
    const partitionWorkspaces: WorkspaceInfo[] = selectedPartition.roots.filter(root => !root.frozen).map((root) => ({
      id: root.workspace_id,
      name: root.name,
      visibility: selectedPartition.scope,
      allow_owner_write: root.allow_owner_write,
      path: root.path,
      root_path: canManageLocal ? root.resolved_path || root.path : undefined,
    }));
    const isCurrentChat = activePartitionId === selectedPartition.id;

    return (
      <section className="korg-panel sv-library-detail" key={selectedPartition.id} ref={list}>
        {loadError}
        {importPreviewSlot}
        <LibraryDetails item={selectedPartition} groups={groups} canManageLocal={canManageLocal}
          en={en} active={isCurrentChat} busy={busyKey !== null || savingFolder}
          folderControls={folderControls} initiallyExpanded={manageFolders === selectedPartition.id}
          onBack={() => { setManageFolders(null); setSelectedPartitionId(null); }}
          onSelectChatPartition={onSelectChatPartition} onOpenRecallTestForPartition={onOpenRecallTestForPartition}
          onUpdatePartition={onUpdatePartition} onDeletePartition={onDeletePartition} onScanPartition={onScanPartition}
          onScanWorkspace={onScanWorkspace} onToggleRootWritePolicy={onToggleRootWritePolicy}
          onOpenDefaultNotesSettings={onOpenDefaultNotesSettings} onRemovePartitionRoot={onRemovePartitionRoot}
          run={runAction} manualForm={manualForm} togglePath={() => setShowManualPath(open => !open)}
          addFolder={() => void handlePickForMode("append_root", selectedPartition.id)}/>

        {canManageLocal ? (
          <PartitionRagOverrideBox
            partition={selectedPartition}
            ragSettings={ragSettings}
            disabled={busyKey !== null}
            onSave={(nextOverrides) =>
              runAction(
                `rag-ov-${selectedPartition.id}`,
                () => onUpdatePartition(selectedPartition.id, { rag_overrides: nextOverrides }),
                nextOverrides
                  ? "已保存分区设置。"
                  : "已恢复目录与全局设置。",
              )
            }
          />
        ) : null}

        {feedback ? (
          <p className={feedback.tone === "error" ? "answer-error" : "panel-hint"} role="status">
            {feedback.text}
          </p>
        ) : null}

        {allFrozen(selectedPartition.roots) ? (
          <p className="panel-hint">{en ? "Search and indexing are paused. Unfreeze a folder under Folders & access."
            : "已暂停检索与索引。可在「目录与权限」中解冻目录。"}</p>
        ) : <CatalogPanel
            onAttachPdf={onAttachPdf}
            key={JSON.stringify(partitionWorkspaces.map(ws => ws.id))}
            workspaces={partitionWorkspaces}
            en={en} canEditCatalog={canManageLocal && !selectedPartition.protected} onChanged={onRefresh}
            partitionId={selectedPartition.id}
            canManage={canManage}
            refreshToken={refreshToken}
            compact
          />}
      </section>
    );
  }

  // ---------- 总览视图（分组 + 分区列表） ----------

  const renderPartitionCard = (partition: KnowledgePartitionInfo) => (
    <LibraryRow key={partition.id} partition={partition} isCurrentChat={activePartitionId === partition.id}
      folderControls={folderControls}
      language={language} bindMenu={bindMenu} setSelectedPartitionId={openPartition} onSelectChatPartition={onSelectChatPartition}/>
  );
  return (
    <section className="korg-panel sv-library" ref={list} onKeyDown={handleLibraryKeys}>
      {loadError}
      {importPreviewSlot}
      <div className="sv-library-tools">
      <div className="korg-controls">
        {canManageLocal && <>
          <button
            type="button"
            className="korg-tool-btn korg-add"
            disabled={busyKey !== null}
            onClick={() => void handlePickForMode("new_partition")}
          >
            <PlusIcon />
            <span>{busyKey === "pick" ? t(language, "korg.picking") : t(language, "korg.addDir")}</span>
          </button>
          <button
            type="button"
            className="korg-tool-btn"
            disabled={busyKey !== null}
            aria-expanded={showManualPath}
            onClick={() => { setShowNewGroup(false); setShowManualPath(open => !open); }}
          >
            <span>{t(language, "korg.pastePath")}</span>
          </button>
          <button
            type="button"
            className="korg-tool-btn"
            disabled={busyKey !== null}
            aria-expanded={showNewGroup}
            onClick={() => { setShowManualPath(false); setShowNewGroup(open => !open); }}
          >
            <span>{t(language, "korg.newGroup")}</span>
          </button>
        </>}
        <button type="button" className="korg-refresh" aria-label={t(language, "korg.refresh")}
          title={t(language, loading ? "korg.loading" : "korg.refresh")}
          disabled={loading || busyKey !== null} onClick={() => void onRefresh()}>
          <RefreshIcon/>
        </button>
      </div>
      {showSearch && <div className="sv-library-filter">
        <SearchIcon width={15} height={15}/>
        <input ref={search} type="text" autoComplete="off" spellCheck={false} value={query}
          onChange={event => { setQuery(event.target.value); setSearchCollapsed({}); }}
          placeholder={en ? "Folder, group or path" : "搜索目录、分组或路径"}
          aria-label={en ? "Search library folders" : "搜索知识库目录"}/>
        {query && <>
          <span role="status" aria-label={en ? "Matching libraries" : "匹配知识库数"}>{count}</span>
          <button type="button" aria-label={en ? "Clear search" : "清空目录搜索"}
            onClick={() => { setQuery(""); search.current?.focus(); }}><CloseIcon width={14} height={14}/></button>
        </>}
      </div>}
      </div>

      {indexQueueDepth > 0 ? (
        <div className="korg-queue-banner" role="status">
          <span>
            {en ? "Indexing · " : "正在索引 · 还剩 "}<strong>{indexQueueDepth}</strong>{en ? " files left" : " 个文件"}
          </span>
          <button
            type="button"
            className="ghost-btn korg-mini-btn"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            {t(language, "korg.refresh")}
          </button>
        </div>
      ) : null}

      {showNewGroup && canManageLocal ? (
        <form className="korg-inline-box" onSubmit={(event) => void handleCreateGroupSubmit(event)}>
          <label className="field-label" htmlFor="new-group-name">
            {en ? "New group" : "新建分组"}
          </label>
          <div className="korg-inline-form">
            <input
              id="new-group-name" autoFocus onKeyDown={event => {
                if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); setShowNewGroup(false); }
              }}
              className="text-input"
              type="text"
              value={newGroupName}
              placeholder={en ? "Projects, writing…" : "例如：开源项目、个人写作"}
              onChange={(event) => setNewGroupName(event.target.value)}
            />
            <button type="submit" className="primary-btn" disabled={busyKey !== null}>
              {en ? "Create" : "创建"}
            </button>
          </div>
        </form>
      ) : null}

      {manualForm}

      {feedback ? (
        <p className={feedback.tone === "error" ? "answer-error" : "panel-hint"} role="status">
          {feedback.text}
        </p>
      ) : null}

      {(showEmpty || noResults) && <div className="sv-library-empty">
        {noResults ? <>
          <SearchIcon width={22} height={22}/>
          <strong>{en ? "No match" : "没找到匹配的目录"}</strong>
          <button type="button" onClick={() => { setQuery(""); search.current?.focus(); }}>
            {en ? "Show all folders" : "显示全部目录"}
          </button>
        </> : <>
          <FolderIcon width={24} height={24}/>
          <strong>{en ? "No folders yet" : "还没有资料目录"}</strong>
          {canManageLocal && <p>{en ? "Add a folder to search its files. The originals stay in place."
            : "选择一个文件夹就能检索其中的资料。原文件保留在原处。"}</p>}
        </>}
      </div>}

      {sections.map(({ group, rows: members }) => {
        const collapsed = currentGroups[group.id] === true;
        return (
          <div key={group.id} className="korg-group-section">
            <div className="korg-group-head">
              {editingGroupId === group.id ? (
                <form
                  className="korg-inline-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const nextName = editingGroupName.trim();
                    if (busyKey || !nextName) return;
                    void runAction(
                      `rename-grp-${group.id}`,
                      async () => {
                        await onRenameGroup(group.id, nextName);
                        setEditingGroupId(null);
                      },
                      `分组已重命名为「${nextName}」。`,
                    );
                  }}
                >
                  <input
                    className="text-input"
                    type="text"
                    value={editingGroupName}
                    disabled={!!busyKey}
                    onChange={(event) => setEditingGroupName(event.target.value)}
                    autoFocus onFocus={event => event.currentTarget.select()}
                    onKeyDown={event => {
                      if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                        event.preventDefault(); setEditingGroupId(null);
                      }
                    }}
                    aria-label={en ? "Edit group name" : "编辑分组名称"}
                  />
                  <button type="submit" className="primary-btn korg-mini-btn" disabled={!!busyKey || !editingGroupName.trim()}>
                    {en ? "Save" : "保存"}
                  </button>
                  <button
                    type="button"
                    className="ghost-btn korg-mini-btn"
                    onClick={() => setEditingGroupId(null)}
                  >
                    {en ? "Cancel" : "取消"}
                  </button>
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    className="korg-group-toggle"
                    aria-expanded={!collapsed}
                    title={group.name}
                    onClick={() =>
                      changeGroups(prev => ({ ...prev, [group.id]: !collapsed }))
                    }
                  >
                    {collapsed ? <ChevronRightIcon/> : <ChevronDownIcon/>}
                    <strong className="korg-group-name">{group.name}</strong>
                    <span className="korg-count-pill">{members.length}</span>
                  </button>
                  {canManageLocal ? (
                    <div className="korg-group-actions">
                      <button
                        type="button"
                        className="ghost-btn korg-xs-btn"
                        disabled={busyKey !== null}
                        title={language === "en" ? `Add folder to ${group.name}` : `向「${group.name}」添加目录`}
                        onClick={() => void handlePickForMode("new_partition", null, group.id)}
                      >
                        <PlusIcon width={16} height={16}/>
                      </button>
                      <button type="button" className="korg-more" aria-expanded={groupMenu?.group.id === group.id}
                        aria-haspopup="menu" disabled={busyKey !== null}
                        title={language === "en" ? "Manage group" : "管理分组"}
                        aria-label={(language === "en" ? "Manage group " : "管理分组 ") + group.name}
                        onClick={event => setGroupMenu(groupMenu?.group.id === group.id ? null : { group, anchor: event.currentTarget })}>
                        <MoreIcon/>
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </div>
            {!collapsed ? (
              members.length > 0 ? (
                <div className="korg-pt-list">{members.map(renderPartitionCard)}</div>
              ) : (
                <p className="muted-small korg-empty-group">
                  {en ? "No folders" : "暂无目录"}
                </p>
              )
            ) : null}
          </div>
        );
      })}

      {ungrouped.length > 0 && <div className="korg-group-section">
        {groups.length > 0 && <div className="korg-group-head">
          <button type="button" className="korg-group-toggle" aria-expanded={!currentGroups.__ungrouped}
            onClick={() => changeGroups(prev => ({ ...prev, __ungrouped: !prev.__ungrouped }))}>
            {currentGroups.__ungrouped ? <ChevronRightIcon/> : <ChevronDownIcon/>}
            <strong className="korg-group-name">{t(language, "korg.ungrouped")}</strong>
            <span className="korg-count-pill">{ungrouped.length}</span>
          </button>
        </div>}
        {(!groups.length || !currentGroups.__ungrouped) &&
          <div className="korg-pt-list">{ungrouped.map(renderPartitionCard)}</div>}
      </div>}
      {menu}
      {disconnect && canManageLocal && <ConfirmAction {...disconnectDetails(disconnect, en)}
        cancel={en ? "Cancel" : "取消"} onCancel={() => setDisconnect(null)} onConfirm={() => {
          setDisconnect(null);
          const current = partitions.find(p => p.id === disconnect.id);
          if (!current || current.protected || current.roots.some(r => r.is_default_notes)
              || libraryPaths(current) !== libraryPaths(disconnect)) {
            setFeedback({ tone: "error", text: en ? "Folders changed. Please retry." : "目录已变化，请重新确认。" });
            return;
          }
          if (!busyKey) void runAction("disconnect", () => onDeletePartition(disconnect.id));
        }}/>}
      {groupMenu && canManageLocal && <ActionMenu label={groupMenu.group.name} anchor={groupMenu.anchor}
        onClose={() => setGroupMenu(null)} items={[
          { label: en ? "Rename group" : "重命名分组", icon: <EditIcon width={16} height={16}/>, select: () => {
            setEditingGroupId(groupMenu.group.id);
            setEditingGroupName(groupMenu.group.name);
          }},
          { label: en ? "Remove group" : "删除分组", icon: <TrashIcon width={16} height={16}/>,
            danger: true, select: () => setRemoving(groupMenu.group) },
        ]}/>}
      {removing && canManageLocal && <ConfirmAction
        title={en ? "Remove group?" : "删除分组？"}
        explanation={en ? "Folders in “" + removing.name + "” will move to Ungrouped. Your files will stay in place."
          : "「" + removing.name + "」中的目录会移到未分组，原文件不受影响。"}
        confirm={en ? "Remove group" : "删除分组"} cancel={en ? "Cancel" : "取消"}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          setRemoving(null);
          void runAction("remove-" + removing.id, () => onDeleteGroup(removing.id),
            en ? "Group removed. All folders retained." : "已删除分组，保留全部目录。");
        }}/>}
    </section>
  );
}
