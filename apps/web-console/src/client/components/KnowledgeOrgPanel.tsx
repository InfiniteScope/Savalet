/**
 * 知识库分区（Partition）与分组（Group）管理原型面板（借鉴 dsh-knowledge）。
 *
 * 交互心智：
 * - 分区 = 独立知识库，对应唯一作用域，内部可挂载 1 个或多个本机根目录；
 *   进入任意分区后可点击“+ 向此分区添加目录”，新目录增量扫描入库并更新统一目录画像；
 * - 分组 = 纯展示分类，用于将相似分区归类（如“开源项目”），绝不影响权限与证据来源。
 */

import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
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
import { ChatFolderIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, FolderIcon, MoreIcon, PlusIcon, RefreshIcon } from "./icons.tsx";
import { t } from "../lib/i18n.ts";
import type { UiLanguage } from "../lib/theme.ts";
import { retainAdvancedOverrides, vectorPolicy, vectorRootCount } from "../lib/partition-retrieval.ts";

export interface KnowledgeOrgPanelProps {
  language?: UiLanguage;
  groups: KnowledgeGroup[];
  partitions: KnowledgePartitionInfo[];
  ragSettings?: RagSettingsSnapshot | null;
  loading: boolean;
  canManage: boolean;
  canManageLocal: boolean;
  activePartitionId: string;
  indexQueueDepth?: number;
  /** 内联目录预览确认卡片，直接显示在知识库面板顶部，不依赖容易被扩展拦截的全屏遮罩弹窗。 */
  importPreviewSlot?: ReactNode;
  refreshToken: number;
  onSelectChatPartition: (partitionId: string) => void;
  onOpenRecallTestForPartition?: (partitionId: string) => void;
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
  onUpdatePartition: (
    partitionId: string,
    patch: { name?: string; group_id?: string | null; rag_overrides?: PartitionRagOverrides | null },
  ) => Promise<void>;
  onDeletePartition: (partitionId: string) => Promise<void>;
  onRemovePartitionRoot: (partitionId: string, workspaceId: string) => Promise<void>;
  onToggleRootWritePolicy?: (workspaceId: string, allowOwnerWrite: boolean) => Promise<void>;
  onOpenDefaultNotesSettings?: () => void;
  onScanPartition: (partitionId: string, mode?: "incremental" | "full") => Promise<void>;
  onScanWorkspace: (workspaceId: string) => Promise<void>;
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
  }, [partition.id, partition.updated_at]);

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

export function KnowledgeOrgPanel({
  language = "zh",
  groups,
  partitions,
  ragSettings = null,
  loading,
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
}: KnowledgeOrgPanelProps) {
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [showManualPath, setShowManualPath] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [manageGroup, setManageGroup] = useState<string | null>(null);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState("");
  const [editingPartitionName, setEditingPartitionName] = useState<string | null>(null);
  const [confirmDeletePartitionId, setConfirmDeletePartitionId] = useState<string | null>(null);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  useEffect(() => {
    setConfirmRebuild(false);
    setConfirmDeletePartitionId(null);
    setEditingPartitionName(null);
    setShowManualPath(false);
  }, [selectedPartitionId]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; tone: "info" | "error" } | null>(null);

  if (!canManage) {
    return (
      <p className="drawer-empty">
        需要主人身份才能管理本机知识库分区与分组。
        <br />
        公开访客仅可只读浏览 <code className="md-inline-code">blog-public</code> 范围内容。
      </p>
    );
  }

  const selectedPartition =
    selectedPartitionId !== null
      ? (partitions.find((item) => item.id === selectedPartitionId) ?? null)
      : null;

  const runAction = async (key: string, fn: () => Promise<void>, successText?: string) => {
    setBusyKey(key);
    setFeedback(null);
    try {
      await fn();
      if (successText) setFeedback({ text: successText, tone: "info" });
    } catch (error) {
      setFeedback({
        text: error instanceof Error ? error.message : "操作失败",
        tone: "error",
      });
    } finally {
      setBusyKey(null);
    }
  };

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
      },
      `已创建分组「${trimmed}」。`,
    );
  };

  // ---------- 分区详情视图 ----------
  if (selectedPartition) {
    const partitionWorkspaces: WorkspaceInfo[] = selectedPartition.roots.map((root) => ({
      id: root.workspace_id,
      name: root.name,
      visibility: selectedPartition.scope,
      allow_owner_write: root.allow_owner_write,
      path: root.path,
    }));
    const isCurrentChat = activePartitionId === selectedPartition.id;

    return (
      <section className="korg-panel">
        {importPreviewSlot}
        <div className="korg-detail-bar">
          <button
            type="button"
            className="ghost-btn korg-mini-btn"
            onClick={() => {
              setSelectedPartitionId(null);
              setEditingPartitionName(null);
              setConfirmDeletePartitionId(null);
              setShowManualPath(false);
            }}
          >
            <ChevronLeftIcon /> 返回总览
          </button>
          <button
            type="button"
            className={isCurrentChat ? "primary-btn korg-mini-btn" : "ghost-btn korg-mini-btn"}
            title={isCurrentChat ? "点击恢复检索全部知识库" : "限定当前对话仅检索此分区"}
            onClick={() => onSelectChatPartition(isCurrentChat ? "" : selectedPartition.id)}
          >
            {isCurrentChat ? "当前范围 ✓" : "用于当前对话"}
          </button>
        </div>

        <div className="korg-detail-head">
          {editingPartitionName !== null ? (
            <form
              className="korg-inline-form"
              onSubmit={(event) => {
                event.preventDefault();
                const nextName = editingPartitionName.trim();
                if (!nextName) return;
                void runAction(
                  "rename-pt",
                  async () => {
                    await onUpdatePartition(selectedPartition.id, { name: nextName });
                    setEditingPartitionName(null);
                  },
                  `分区已重命名为「${nextName}」。`,
                );
              }}
            >
              <input
                className="text-input"
                type="text"
                value={editingPartitionName}
                onChange={(event) => setEditingPartitionName(event.target.value)}
                aria-label="新分区名称"
              />
              <button type="submit" className="primary-btn korg-mini-btn" disabled={busyKey !== null}>
                保存
              </button>
              <button
                type="button"
                className="ghost-btn korg-mini-btn"
                onClick={() => setEditingPartitionName(null)}
              >
                取消
              </button>
            </form>
          ) : (
            <div className="korg-title-row">
              <div className="korg-title-main">
                <h3 className="korg-detail-title" title={selectedPartition.name}>
                  {selectedPartition.name}
                </h3>
                {selectedPartition.protected ? <span className="tag tag-draft">公开</span> : null}
              </div>
              {canManageLocal ? (
                <button
                  type="button"
                  className="ghost-btn korg-mini-btn"
                  onClick={() => setEditingPartitionName(selectedPartition.name)}
                >
                  重命名
                </button>
              ) : null}
            </div>
          )}

          <div className="korg-stat-grid">
            <div className="korg-stat-cell">
              <span className="korg-stat-label">挂载目录</span>
              <strong className="korg-stat-value">{selectedPartition.roots.length} 个</strong>
            </div>
            <div className="korg-stat-cell">
              <span className="korg-stat-label">已索引文档</span>
              <strong className="korg-stat-value">
                {selectedPartition.indexed_count} / {selectedPartition.file_count}
              </strong>
            </div>
          </div>

          <div className="korg-detail-meta-list">
            <div className="korg-kv-row">
              <span className="korg-small-label">作用域</span>
              <code className="korg-scope-code" title={selectedPartition.scope}>
                {selectedPartition.scope}
              </code>
            </div>
            {canManageLocal ? (
              <div className="korg-kv-row">
                <label className="korg-small-label" htmlFor="detail-group-select">
                  所属分组
                </label>
                <select
                  id="detail-group-select"
                  className="select-input korg-detail-select"
                  value={selectedPartition.group_id ?? ""}
                  disabled={busyKey !== null}
                  onChange={(event) => {
                    const nextGroupId = event.target.value || null;
                    void runAction(
                      `move-${selectedPartition.id}`,
                      () => onUpdatePartition(selectedPartition.id, { group_id: nextGroupId }),
                      "已更新分区所属分组。",
                    );
                  }}
                >
                  <option value="">未分组</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>

          <div className="korg-rag-quick-row">
            {onOpenRecallTestForPartition ? (
              <button
                type="button"
                className="ghost-btn korg-mini-btn"
                onClick={() => onOpenRecallTestForPartition(selectedPartition.id)}
              >
                召回测试
              </button>
            ) : null}
            <button
              type="button"
              className="ghost-btn korg-mini-btn"
              disabled={busyKey !== null}
              title="按当前分块与向量配置对分区内全部文档重新切块与索引"
              aria-expanded={confirmRebuild}
              onClick={() => setConfirmRebuild(open => !open)}
            >
              {busyKey === `rebuild-pt-${selectedPartition.id}` ? "重建中…" : "全量重建索引"}
            </button>
          </div>
          {confirmRebuild && (
            <div className="mc-rebuild-confirm">
              <p>按当前配置重新处理“{selectedPartition.name}”的 {selectedPartition.file_count.toLocaleString()} 个文件。启用远程解析或向量模型时，文档内容会发送到所选服务，可能产生费用。</p>
              <div className="korg-rag-quick-row">
                <button type="button" className="ghost-btn korg-mini-btn" onClick={() => setConfirmRebuild(false)}>取消</button>
                <button type="button" className="v2-mc-primary" disabled={busyKey !== null}
                  onClick={() => {
                    setConfirmRebuild(false);
                    void runAction(`rebuild-pt-${selectedPartition.id}`,
                      () => onScanPartition(selectedPartition.id, "full"), "已提交分区重建任务。");
                  }}>确认重建</button>
              </div>
            </div>
          )}
        </div>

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

        <div className="korg-section">
          <div className="korg-sec-head">
            <div className="korg-sec-title-wrap">
              <h4 className="korg-section-title">挂载目录</h4>
              <span className="korg-count-pill">{selectedPartition.roots.length}</span>
            </div>
            <button
              type="button"
              className="ghost-btn korg-mini-btn"
              disabled={busyKey !== null}
              onClick={() =>
                void runAction(
                  `scan-pt-${selectedPartition.id}`,
                  () => onScanPartition(selectedPartition.id),
                  "分区增量扫描完成，统一目录画像正在后台更新。",
                )
              }
            >
              <RefreshIcon />
              {busyKey === `scan-pt-${selectedPartition.id}` ? "扫描中…" : "扫描分区"}
            </button>
          </div>

          {canManageLocal && !selectedPartition.protected ? (
            <div className="korg-action-bar">
              <button
                type="button"
                className="primary-btn korg-mini-btn korg-action-main"
                disabled={busyKey !== null}
                onClick={() => void handlePickForMode("append_root", selectedPartition.id)}
              >
                <PlusIcon />
                向此分区添加目录
              </button>
              <button
                type="button"
                className={
                  showManualPath
                    ? "ghost-btn korg-mini-btn korg-toggle-active"
                    : "ghost-btn korg-mini-btn"
                }
                disabled={busyKey !== null}
                onClick={() => setShowManualPath((open) => !open)}
              >
                {showManualPath ? "收起路径" : "粘贴路径"}
              </button>
            </div>
          ) : null}

          {canManageLocal && !selectedPartition.protected && showManualPath ? (
            <form
              className="korg-inline-box"
              onSubmit={(event) => void handleManualSubmit(event, "append_root", selectedPartition.id)}
            >
              <div className="korg-inline-form">
                <input
                  className="text-input"
                  type="text"
                  value={manualPath}
                  placeholder="粘贴本机目录绝对路径…"
                  aria-label="要追加到当前分区的本机目录绝对路径"
                  onChange={(event) => setManualPath(event.target.value)}
                />
                <button type="submit" className="primary-btn korg-mini-btn" disabled={busyKey !== null}>
                  预览确认
                </button>
              </div>
            </form>
          ) : null}

          <ul className="korg-root-list">
            {selectedPartition.roots.map((root) => (
              <li key={root.workspace_id} className="korg-root-card">
                <div className="korg-root-head">
                  <strong className="korg-root-name" title={root.name}>
                    {root.name}
                  </strong>
                  <div className="korg-btn-row korg-nowrap-row">
                    <span className="tag">
                      {root.indexed_count}/{root.file_count} 文档
                    </span>
                    {root.is_default_notes ? (
                      <span
                        className="tag tag-jade"
                        title="Savalet 新建的笔记与总结默认存放在这里"
                      >
                        默认笔记区
                      </span>
                    ) : selectedPartition.protected ? (
                      <span className="tag" title="公开博客目录始终保持只读">
                        只读
                      </span>
                    ) : (
                      <span
                        className={root.allow_owner_write ? "tag tag-jade" : "tag"}
                        title={
                          root.allow_owner_write
                            ? "已允许 Savalet 对此目录发起笔记新建或修订（每次写盘均需你逐次确认）"
                            : "当前为只读模式，Savalet 不会修改此目录内的任何文件"
                        }
                      >
                        {root.allow_owner_write ? "可修订" : "只读"}
                      </span>
                    )}
                  </div>
                </div>
                <p className="korg-root-path" title={root.path}>
                  {root.path}
                </p>
                <div className="korg-root-actions">
                  <button
                    type="button"
                    className="ghost-btn korg-mini-btn"
                    disabled={busyKey !== null}
                    onClick={() =>
                      void runAction(
                        `scan-ws-${root.workspace_id}`,
                        () => onScanWorkspace(root.workspace_id),
                        `目录「${root.name}」增量扫描完成。`,
                      )
                    }
                  >
                    <RefreshIcon />
                    {busyKey === `scan-ws-${root.workspace_id}` ? "扫描中…" : "增量扫描"}
                  </button>
                  {canManageLocal && root.is_default_notes && onOpenDefaultNotesSettings ? (
                    <button
                      type="button"
                      className="ghost-btn korg-mini-btn"
                      disabled={busyKey !== null}
                      title="前往「设置 → 存储与数据」自定义默认笔记目录路径"
                      onClick={onOpenDefaultNotesSettings}
                    >
                      更改位置
                    </button>
                  ) : null}
                  {canManageLocal &&
                  !selectedPartition.protected &&
                  !root.is_default_notes &&
                  onToggleRootWritePolicy ? (
                    <button
                      type="button"
                      className={
                        root.allow_owner_write
                          ? "ghost-btn korg-mini-btn korg-toggle-active"
                          : "ghost-btn korg-mini-btn"
                      }
                      disabled={busyKey !== null}
                      title={
                        root.allow_owner_write
                          ? "切换回只读模式，禁止对此目录发起笔记写入或修订"
                          : "允许 Savalet 对此目录内的笔记发起新建或修订（每次写盘均需你逐次确认，修订现有笔记会展示 Diff 并自动备份）"
                      }
                      onClick={() =>
                        void runAction(
                          `write-ws-${root.workspace_id}`,
                          () => onToggleRootWritePolicy(root.workspace_id, !root.allow_owner_write),
                          root.allow_owner_write
                            ? `已将「${root.name}」设为只读。`
                            : `已允许对「${root.name}」发起笔记新建或修订（每次写盘均需你逐次确认）。`,
                        )
                      }
                    >
                      {busyKey === `write-ws-${root.workspace_id}`
                        ? "更新中…"
                        : root.allow_owner_write
                          ? "设为只读"
                          : "允许修订"}
                    </button>
                  ) : null}
                  {canManageLocal && !selectedPartition.protected && selectedPartition.roots.length > 1 ? (
                    <button
                      type="button"
                      className="danger-btn korg-mini-btn"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void runAction(
                          `rm-root-${root.workspace_id}`,
                          () => onRemovePartitionRoot(selectedPartition.id, root.workspace_id),
                          `已从分区移除目录「${root.name}」（本机磁盘文件未删除）。`,
                        )
                      }
                    >
                      移除目录
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </div>

        <div className="korg-section">
          <CatalogPanel
            workspaces={partitionWorkspaces}
            partitionId={selectedPartition.id}
            canManage={canManage}
            refreshToken={refreshToken}
            compact
          />
        </div>

        {canManageLocal && !selectedPartition.protected ? (
          <div className="korg-danger-zone">
            {confirmDeletePartitionId === selectedPartition.id ? (
              <div className="korg-confirm-bar">
                <span className="muted-small">
                  确定解绑分区「{selectedPartition.name}」及其下 {selectedPartition.roots.length}{" "}
                  个目录？（保留磁盘文件）
                </span>
                <div className="korg-btn-row">
                  <button
                    type="button"
                    className="ghost-btn korg-mini-btn"
                    onClick={() => setConfirmDeletePartitionId(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="danger-btn korg-mini-btn"
                    disabled={busyKey !== null}
                    onClick={() =>
                      void runAction(`del-pt-${selectedPartition.id}`, async () => {
                        await onDeletePartition(selectedPartition.id);
                        setSelectedPartitionId(null);
                        setConfirmDeletePartitionId(null);
                      })
                    }
                  >
                    确认解绑
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="ghost-btn korg-mini-btn korg-danger-trigger"
                title="仅移除知识库记录，不会删除本机磁盘上的文件"
                onClick={() => setConfirmDeletePartitionId(selectedPartition.id)}
              >
                解绑分区（保留本地文件）
              </button>
            )}
          </div>
        ) : null}
      </section>
    );
  }

  // ---------- 总览视图（分组 + 分区列表） ----------
  const ungroupedPartitions = partitions.filter((partition) => !partition.group_id);

  const renderPartitionCard = (partition: KnowledgePartitionInfo) => {
    const isCurrentChat = activePartitionId === partition.id;
    const primaryPath = partition.roots[0]?.path ?? "";
    const scopeLabel = t(language, isCurrentChat ? "korg.clearScope" : "korg.useInChat");
    return (
      <article key={partition.id} className={isCurrentChat ? "korg-pt-card korg-pt-card-active" : "korg-pt-card"}>
        <button type="button" className="korg-open" title={partition.name + "\n" + (primaryPath || partition.scope)}
          aria-label={t(language, "korg.enter") + " " + partition.name}
          onClick={() => setSelectedPartitionId(partition.id)}>
          <FolderIcon width={17} height={17}/>
          <span className="korg-info">
            <strong>{partition.name}</strong>
            <span className="korg-attributes">
              <span>{t(language, "korg.dirsAndIndexed", {
                roots: partition.roots.length, indexed: partition.indexed_count, total: partition.file_count,
              })}</span>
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
          aria-pressed={isCurrentChat} onClick={() => onSelectChatPartition(isCurrentChat ? "" : partition.id)}>
          {isCurrentChat ? <CheckIcon/> : <ChatFolderIcon/>}
        </button>
      </article>
    );
  };

  return (
    <section className="korg-panel">
      {importPreviewSlot}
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
            onClick={() => setShowManualPath((open) => !open)}
          >
            <span>{t(language, "korg.pastePath")}</span>
          </button>
          <button
            type="button"
            className="korg-tool-btn"
            disabled={busyKey !== null}
            onClick={() => setShowNewGroup((open) => !open)}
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

      {indexQueueDepth > 0 ? (
        <div className="korg-queue-banner" role="status">
          <span>
            后台索引中 · 剩余 <strong>{indexQueueDepth}</strong> 个文件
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
            新建分组
          </label>
          <div className="korg-inline-form">
            <input
              id="new-group-name"
              className="text-input"
              type="text"
              value={newGroupName}
              placeholder="例如：开源项目、个人写作"
              onChange={(event) => setNewGroupName(event.target.value)}
            />
            <button type="submit" className="primary-btn" disabled={busyKey !== null}>
              创建
            </button>
          </div>
        </form>
      ) : null}

      {showManualPath && canManageLocal ? (
        <form
          className="korg-inline-box"
          onSubmit={(event) => void handleManualSubmit(event, "new_partition")}
        >
          <label className="field-label" htmlFor="manual-dir-path">
            本机目录路径
          </label>
          <div className="korg-inline-form">
            <input
              id="manual-dir-path"
              className="text-input"
              type="text"
              value={manualPath}
              placeholder="粘贴绝对路径，预览确认后入库"
              onChange={(event) => setManualPath(event.target.value)}
            />
            <button type="submit" className="primary-btn" disabled={busyKey !== null}>
              预览
            </button>
          </div>
        </form>
      ) : null}

      {feedback ? (
        <p className={feedback.tone === "error" ? "answer-error" : "panel-hint"} role="status">
          {feedback.text}
        </p>
      ) : null}

      {groups.map((group) => {
        const members = partitions.filter((partition) => partition.group_id === group.id);
        const collapsed = collapsedGroups[group.id] === true;
        return (
          <div key={group.id} className="korg-group-section">
            <div className="korg-group-head">
              {editingGroupId === group.id ? (
                <form
                  className="korg-inline-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const nextName = editingGroupName.trim();
                    if (!nextName) return;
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
                    onChange={(event) => setEditingGroupName(event.target.value)}
                    aria-label="编辑分组名称"
                  />
                  <button type="submit" className="primary-btn korg-mini-btn">
                    保存
                  </button>
                  <button
                    type="button"
                    className="ghost-btn korg-mini-btn"
                    onClick={() => setEditingGroupId(null)}
                  >
                    取消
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
                      setCollapsedGroups((prev) => ({ ...prev, [group.id]: !collapsed }))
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
                      <button type="button" className="korg-more" aria-expanded={manageGroup === group.id}
                        title={language === "en" ? "Manage group" : "管理分组"}
                        aria-label={(language === "en" ? "Manage group " : "管理分组 ") + group.name}
                        onClick={() => setManageGroup(manageGroup === group.id ? null : group.id)}>
                        <MoreIcon/>
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </div>
            {manageGroup === group.id && canManageLocal && (
              <div className="korg-group-edit">
                <button
                  type="button"
                  className="ghost-btn korg-xs-btn"
                  onClick={() => {
                    setManageGroup(null);
                    setEditingGroupId(group.id);
                    setEditingGroupName(group.name);
                  }}
                >
                  重命名
                </button>
                <button
                  type="button"
                  className="ghost-btn korg-xs-btn"
                  title="仅删除分组本身，成员分区将自动退回“未分组”，不删文件"
                  disabled={busyKey !== null}
                  onClick={() =>
                    void runAction(
                      `del-grp-${group.id}`,
                      () => onDeleteGroup(group.id),
                      `已删除分组「${group.name}」，成员分区已保留并退回未分组。`,
                    )
                  }
                >
                  删除分组
                </button>
              </div>
            )}
            {!collapsed ? (
              members.length > 0 ? (
                <div className="korg-pt-list">{members.map(renderPartitionCard)}</div>
              ) : (
                <p className="muted-small korg-empty-group">
                  {language === "en" ? "No partitions yet." : "暂无分区"}
                </p>
              )
            ) : null}
          </div>
        );
      })}

      <div className="korg-group-section">
        <div className="korg-group-head">
          <button
            type="button"
            className="korg-group-toggle"
            aria-expanded={!collapsedGroups.__ungrouped}
            onClick={() =>
              setCollapsedGroups((prev) => ({ ...prev, __ungrouped: !prev.__ungrouped }))
            }
          >
            {collapsedGroups.__ungrouped ? <ChevronRightIcon/> : <ChevronDownIcon/>}
            <strong className="korg-group-name">
              {language === "en" ? t(language, "korg.ungrouped") : "未分组分区"}
            </strong>
            <span className="korg-count-pill">{ungroupedPartitions.length}</span>
          </button>
        </div>
        {!collapsedGroups.__ungrouped ? (
          ungroupedPartitions.length > 0 ? (
            <div className="korg-pt-list">{ungroupedPartitions.map(renderPartitionCard)}</div>
          ) : (
            <p className="muted-small korg-empty-group">
              {language === "en" ? "All partitions grouped." : "均已分组"}
            </p>
          )
        ) : null}
      </div>
    </section>
  );
}
